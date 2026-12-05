# 1C-Doktor: 1C:Enterprise server and DBMS check (read-only).
# Collects: 1C server services (ragent/ras), working processes (rphost/rmngr), srvinfo,
# cluster settings via rac (RAS), local MS SQL Server and PostgreSQL settings.
# NOTE: keep this file ASCII-only (Windows PowerShell 5.1 compatibility).
param(
    [Parameter(Mandatory = $true)][string]$InputFile,
    [Parameter(Mandatory = $true)][string]$OutFile
)
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'

function Write-JsonFile($obj, [string]$path) {
    $json = $obj | ConvertTo-Json -Depth 10 -Compress
    [IO.File]::WriteAllText($path, $json, (New-Object Text.UTF8Encoding($false)))
}

function Get-DirSize([string]$Path, [int]$MaxFiles = 300000) {
    $total = [int64]0; $count = 0; $truncated = $false
    if (-not (Test-Path -LiteralPath $Path -PathType Container)) { return @{ exists = $false; bytes = [int64]0; files = 0 } }
    $stack = New-Object System.Collections.Stack
    $stack.Push($Path)
    while ($stack.Count -gt 0) {
        $d = $stack.Pop()
        try {
            $di = New-Object IO.DirectoryInfo($d)
            foreach ($f in $di.GetFiles()) { $total += $f.Length; $count++ }
            foreach ($s in $di.GetDirectories()) { if (-not ($s.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $stack.Push($s.FullName) } }
        } catch {}
        if ($count -gt $MaxFiles) { $truncated = $true; break }
    }
    return @{ exists = $true; bytes = $total; files = $count; truncated = $truncated }
}

function Test-Tcp([string]$hostName, [int]$port, [int]$timeoutMs = 2000) {
    $c = New-Object Net.Sockets.TcpClient
    try {
        $sw = [Diagnostics.Stopwatch]::StartNew()
        $ar = $c.BeginConnect($hostName, $port, $null, $null)
        if (-not $ar.AsyncWaitHandle.WaitOne($timeoutMs)) { return @{ ok = $false; error = 'timeout' } }
        $c.EndConnect($ar)
        return @{ ok = $true; ms = [math]::Round($sw.Elapsed.TotalMilliseconds, 1) }
    } catch { return @{ ok = $false; error = [string]$_.Exception.InnerException.Message } } finally { $c.Close() }
}

# virtual machine detection and disk latency probe
. (Join-Path $PSScriptRoot 'storage.ps1')
$vmInfo = $null
try { $vmInfo = Get-VmInfo } catch {}
$isVm = [bool]($vmInfo -and $vmInfo.isVirtual)
$probeTargets = @{}

$mediaMap = @{ '0' = 'Unspecified'; '3' = 'HDD'; '4' = 'SSD'; '5' = 'SCM' }
$physical = @{}
foreach ($pd in (Get-PhysicalDisk -ErrorAction SilentlyContinue)) {
    $m = [string]$pd.MediaType
    if ($mediaMap.ContainsKey($m)) { $m = $mediaMap[$m] }
    $virt = (($isVm -and [string]$pd.BusType -ne 'USB') -or ([string]$pd.FriendlyName -match $script:VirtualDiskModel))
    $rep = $m
    if (-not $virt -and (-not $m -or $m -eq 'Unspecified') -and [string]$pd.BusType -eq 'NVMe') { $m = 'SSD' }
    $physical[[string]$pd.DeviceId] = @{ media = $m; mediaReported = $rep; virtual = $virt; bus = [string]$pd.BusType; model = [string]$pd.FriendlyName }
}
function Get-DriveMedia([string]$path) {
    if ($path -notmatch '^([A-Za-z]):') { return $null }
    $letter = $Matches[1]
    try {
        $part = Get-Partition -DriveLetter $letter -ErrorAction Stop | Select-Object -First 1
        $info = $physical[[string]$part.DiskNumber]
        $free = $null
        try { $free = [math]::Round((Get-PSDrive -Name $letter).Free / 1GB, 1) } catch {}
        $L = $letter.ToUpperInvariant()
        if (-not $probeTargets.ContainsKey($L)) { $probeTargets[$L] = @{ letter = $L; readFiles = New-Object System.Collections.ArrayList; writeDirs = New-Object System.Collections.ArrayList } }
        [void]$probeTargets[$L].readFiles.Add($path)
        $dir = $path
        if (Test-Path -LiteralPath $path -PathType Leaf) { $dir = Split-Path -Parent $path }
        [void]$probeTargets[$L].writeDirs.Add($dir)
        if ($info) { return @{ letter = $L; media = $info.media; mediaReported = $info.mediaReported; virtual = $info.virtual; bus = $info.bus; model = $info.model; freeGB = $free } }
    } catch {}
    return @{ letter = $letter.ToUpperInvariant(); media = 'Unspecified' }
}

# Split a service command line into arguments (handles quotes)
function Split-CmdLine([string]$s) {
    $out = New-Object System.Collections.ArrayList
    $cur = ''; $q = $false
    foreach ($ch in $s.ToCharArray()) {
        if ($ch -eq '"') { $q = -not $q; continue }
        if ($ch -eq ' ' -and -not $q) { if ($cur) { [void]$out.Add($cur); $cur = '' }; continue }
        $cur += $ch
    }
    if ($cur) { [void]$out.Add($cur) }
    return @($out)
}

# Run a console tool, decode output as UTF-8 or OEM (cp866) - whichever is valid
function Invoke-Tool([string]$exe, [string]$arguments, [int]$timeoutMs = 20000) {
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = $exe
    $psi.Arguments = $arguments
    $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.CreateNoWindow = $true
    $pr = [Diagnostics.Process]::Start($psi)
    $ms = New-Object IO.MemoryStream
    $copy = $pr.StandardOutput.BaseStream.CopyToAsync($ms)
    $errTask = $pr.StandardError.ReadToEndAsync()
    if (-not $pr.WaitForExit($timeoutMs)) { try { $pr.Kill() } catch {}; return @{ ok = $false; error = 'timeout' } }
    try { [void]$copy.Wait(3000) } catch {}
    $bytes = $ms.ToArray()
    $text = $null
    try { $text = (New-Object Text.UTF8Encoding($false, $true)).GetString($bytes) } catch { $text = [Text.Encoding]::GetEncoding(866).GetString($bytes) }
    $err = ''
    try { $err = $errTask.Result } catch {}
    return @{ ok = ($pr.ExitCode -eq 0); code = $pr.ExitCode; out = $text; err = [string]$err }
}

$inp = $null
try { $inp = [IO.File]::ReadAllText($InputFile) | ConvertFrom-Json } catch {}

$result = @{ schema = 1; timestamp = (Get-Date).ToString('o'); computer = $env:COMPUTERNAME; errors = @() }
$sw = [Diagnostics.Stopwatch]::StartNew()

# ---------------- machine ----------------
try {
    $os = Get-CimInstance Win32_OperatingSystem
    $cs = Get-CimInstance Win32_ComputerSystem
    $cpu = @(Get-CimInstance Win32_Processor)
    $result.machine = @{
        caption = [string]$os.Caption; totalMemMB = [math]::Round($cs.TotalPhysicalMemory / 1MB); freeMemMB = [math]::Round($os.FreePhysicalMemory / 1KB)
        cpu = [string]$cpu[0].Name; cores = ($cpu | Measure-Object -Property NumberOfCores -Sum).Sum; logical = ($cpu | Measure-Object -Property NumberOfLogicalProcessors -Sum).Sum
        isVirtual = (([string]$cs.Model -match 'Virtual|VMware|KVM|HVM|Xen|QEMU') -or $isVm)
        hypervisor = $(if ($vmInfo) { [string]$vmInfo.hypervisor } else { '' })
    }
    if ($isVm) { $result.vm = $vmInfo }
    $out = (& powercfg.exe /getactivescheme) -join ' '
    if ($out -match '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})') { $result.machine.powerGuid = $Matches[1].ToLowerInvariant() }
} catch { $result.errors += "machine: $($_.Exception.Message)" }

# ---------------- services ----------------
$services = @()
$agents = @()
try {
    foreach ($s in (Get-CimInstance Win32_Service)) {
        $pn = [string]$s.PathName
        $kind = $null
        if ($pn -match 'ragent\.exe') { $kind = 'ragent' }
        elseif ($pn -match '\\ras\.exe') { $kind = 'ras' }
        elseif ([string]$s.Name -match '^MSSQL(\$|SERVER$)') { $kind = 'mssql' }
        elseif ($pn -match 'pg_ctl\.exe|postgres\.exe') { $kind = 'postgres' }
        elseif ([string]$s.Name -match '^1C:Enterprise') { $kind = 'onec' }
        if (-not $kind) { continue }
        $o = @{ kind = $kind; name = [string]$s.Name; display = [string]$s.DisplayName; state = [string]$s.State; startMode = [string]$s.StartMode; account = [string]$s.StartName; path = $pn; pid = [int]$s.ProcessId }
        if ($kind -eq 'ragent') {
            $cmdArgs = @(Split-CmdLine $pn)
            $o.exe = $cmdArgs[0]
            $o.debug = $false
            for ($i = 1; $i -lt $cmdArgs.Count; $i++) {
                $arg = [string]$cmdArgs[$i]
                if ($arg -eq '-debug') { $o.debug = $true }
                elseif ($arg -eq '-port') { $o.port = [int]$cmdArgs[$i + 1] }
                elseif ($arg -eq '-regport') { $o.regport = [int]$cmdArgs[$i + 1] }
                elseif ($arg -eq '-range') { $o.range = [string]$cmdArgs[$i + 1] }
                elseif ($arg -eq '-d') { $o.srvinfo = [string]$cmdArgs[$i + 1] }
                elseif ($arg -eq '-http' -or $arg -eq '-tcp') { $o.debugProto = $arg }
            }
            if ($o.exe -match '\\(\d+\.\d+\.\d+\.\d+)\\bin\\') { $o.version = $Matches[1] }
            if (-not $o.port) { $o.port = 1540 }
            if (-not $o.regport) { $o.regport = $o.port + 1 }
            $agents += $o
        }
        if ($kind -eq 'postgres') {
            if ($pn -match '-D\s+"([^"]+)"') { $o.dataDir = $Matches[1] } elseif ($pn -match '-D\s+(\S+)') { $o.dataDir = $Matches[1] }
            if ($pn -match '\\(\d+(\.\d+)?)\\bin\\') { $o.version = $Matches[1] }
        }
        if ($kind -eq 'ras' -and $pn -match '--port[= ](\d+)') { $o.port = [int]$Matches[1] }
        $services += $o
    }
} catch { $result.errors += "services: $($_.Exception.Message)" }
$result.services = $services

# ---------------- srvinfo ----------------
$srv = @()
foreach ($a in $agents) {
    $dir = $a.srvinfo
    if (-not $dir) { continue }
    $o = @{ path = $dir; agent = $a.name; drive = (Get-DriveMedia $dir); clusters = @() }
    foreach ($reg in (Get-ChildItem -LiteralPath $dir -Directory -Filter 'reg_*' -ErrorAction SilentlyContinue)) {
        $c = @{ name = $reg.Name; snccntx = [int64]0; snccntxDirs = 0; infobases = 0 }
        foreach ($sd in (Get-ChildItem -LiteralPath $reg.FullName -Directory -ErrorAction SilentlyContinue)) {
            if ($sd.Name -like 'snccntx*') { $c.snccntxDirs++; $c.snccntx += (Get-DirSize $sd.FullName 100000).bytes }
            elseif ($sd.Name -match '^[0-9a-f]{8}-') { $c.infobases++ }
        }
        $lst = Join-Path $reg.FullName '1CV8Clst.lst'
        if (Test-Path -LiteralPath $lst) { $c.lstBytes = (Get-Item -LiteralPath $lst).Length }
        $o.clusters += $c
    }
    $srv += $o
}
$result.srvinfo = $srv

# ---------------- processes ----------------
$procs = @()
try {
    foreach ($p in (Get-Process -Name 'ragent', 'rmngr', 'rphost', 'ras', 'sqlservr', 'postgres' -ErrorAction SilentlyContinue)) {
        $o = @{ name = $p.ProcessName; pid = $p.Id; ws = [int64]$p.WorkingSet64; priv = [int64]$p.PrivateMemorySize64; handles = $p.HandleCount }
        try { $o.cpuSec = [math]::Round($p.TotalProcessorTime.TotalSeconds) } catch {}
        try { $o.started = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() } catch {}
        try { $o.path = $p.Path; $o.version = $p.MainModule.FileVersionInfo.FileVersion } catch {}
        try { $o.threads = $p.Threads.Count } catch {}
        $procs += $o
    }
} catch {}
$result.processes = $procs

# ---------------- Defender exclusions (for srvinfo and DB files) ----------------
try {
    $mp = Get-MpPreference -ErrorAction Stop
    $st = Get-MpComputerStatus -ErrorAction SilentlyContinue
    $result.defender = @{ realtime = [bool]$st.RealTimeProtectionEnabled; paths = @($mp.ExclusionPath | Where-Object { $_ }); processes = @($mp.ExclusionProcess | Where-Object { $_ }) }
} catch {}

# ---------------- cluster via rac ----------------
try {
    $r = $inp.rac
    $rhost = 'localhost'; $rport = 1545
    if ($r -and $r.host) { $rhost = [string]$r.host }
    if ($r -and $r.port) { $rport = [int]$r.port }
    $rac = @{ host = $rhost; port = $rport; reach = (Test-Tcp $rhost $rport 2000) }
    $exe = $null
    if ($r -and $r.exe -and (Test-Path -LiteralPath ([string]$r.exe))) { $exe = [string]$r.exe }
    if (-not $exe) { foreach ($a in $agents) { $cand = Join-Path (Split-Path $a.exe -Parent) 'rac.exe'; if (Test-Path -LiteralPath $cand) { $exe = $cand; break } } }
    if (-not $exe -and $r -and $r.candidates) { foreach ($cand in $r.candidates) { if (Test-Path -LiteralPath ([string]$cand)) { $exe = [string]$cand; break } } }
    $rac.exe = $exe
    if ($rac.reach.ok -and $exe) {
        $target = "${rhost}:$rport"
        $auth = ''
        if ($r -and $r.user) { $auth = ' --cluster-user="' + ([string]$r.user).Replace('"', '') + '"'; if ($r.pwd) { $auth += ' --cluster-pwd="' + ([string]$r.pwd).Replace('"', '') + '"' } }
        $ver = Invoke-Tool $exe "agent version $target" 10000
        $rac.agentVersion = ([string]$ver.out).Trim()
        $cl = Invoke-Tool $exe "cluster list $target" 15000
        $rac.clusterList = $cl.out
        if (-not $cl.ok) { $rac.error = ([string]$cl.err).Trim() }
        $rac.clusters = @()
        $ids = @([regex]::Matches([string]$cl.out, '(?m)^cluster\s*:\s*([0-9a-f-]{36})') | ForEach-Object { $_.Groups[1].Value }) | Select-Object -First 3
        foreach ($id in $ids) {
            $c = @{ id = $id }
            $c.servers = (Invoke-Tool $exe "server list --cluster=$id$auth $target" 15000)
            $c.processes = (Invoke-Tool $exe "process list --cluster=$id$auth $target" 15000)
            $c.infobases = (Invoke-Tool $exe "infobase summary list --cluster=$id$auth $target" 15000)
            $c.sessions = (Invoke-Tool $exe "session list --cluster=$id$auth $target" 20000)
            $c.connections = (Invoke-Tool $exe "connection list --cluster=$id$auth $target" 20000)
            $c.locks = (Invoke-Tool $exe "lock list --cluster=$id$auth $target" 20000)
            foreach ($k in 'servers', 'processes', 'infobases', 'sessions', 'connections', 'locks') {
                $v = $c[$k]
                $c[$k] = @{ ok = $v.ok; out = $v.out; err = ([string]$v.err).Trim() }
                if ($k -in 'sessions', 'connections', 'locks' -and $v.out -and $v.out.Length -gt 400000) { $c[$k].out = $v.out.Substring(0, 400000); $c[$k].truncated = $true }
            }
            $rac.clusters += $c
        }
    }
    $result.rac = $rac
} catch { $result.errors += "rac: $($_.Exception.Message)" }

# ---------------- MS SQL Server ----------------
if ($inp -and $inp.dbms) {
    $sqlRes = @()
    foreach ($s in ($services | Where-Object { $_.kind -eq 'mssql' -and $_.state -eq 'Running' })) {
        $inst = '.'
        if ($s.name -match '^MSSQL\$(.+)$') { $inst = '.\' + $Matches[1] }
        $o = @{ instance = $inst; service = $s.name; account = $s.account }
        $cn = $null
        try {
            $cn = New-Object System.Data.SqlClient.SqlConnection("Server=$inst;Integrated Security=SSPI;Connect Timeout=5;Application Name=1C-Doktor")
            $cn.Open()
            $q = {
                param($sql)
                $cmd = $cn.CreateCommand(); $cmd.CommandText = $sql; $cmd.CommandTimeout = 15
                $rd = $cmd.ExecuteReader()
                $rows = @()
                while ($rd.Read()) {
                    $row = @{}
                    for ($i = 0; $i -lt $rd.FieldCount; $i++) { $v = $rd.GetValue($i); if ($v -is [DBNull]) { $v = $null }; $row[$rd.GetName($i)] = $v }
                    $rows += $row
                }
                $rd.Close()
                return $rows
            }
            $o.version = @(& $q "SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(64)) AS v, CAST(SERVERPROPERTY('Edition') AS nvarchar(128)) AS e, CAST(SERVERPROPERTY('ProductLevel') AS nvarchar(32)) AS l")[0]
            $o.config = @{}
            foreach ($row in @(& $q "SELECT name, CAST(value_in_use AS bigint) AS v FROM sys.configurations WHERE name IN ('max server memory (MB)','min server memory (MB)','max degree of parallelism','cost threshold for parallelism','optimize for ad hoc workloads')")) { $o.config[[string]$row.name] = [int64]$row.v }
            $o.tempdbFiles = [int]@(& $q "SELECT COUNT(*) AS c FROM tempdb.sys.database_files WHERE type = 0")[0].c
            $o.ple = $null
            try { $o.ple = [int64]@(& $q "SELECT TOP 1 cntr_value AS v FROM sys.dm_os_performance_counters WHERE counter_name = 'Page life expectancy' AND object_name LIKE '%Buffer Manager%'")[0].v } catch {}
            try { $o.memModel = [string]@(& $q "SELECT sql_memory_model_desc AS v FROM sys.dm_os_sys_info")[0].v } catch {}
            try { $o.ifi = [string]@(& $q "SELECT TOP 1 instant_file_initialization_enabled AS v FROM sys.dm_server_services WHERE servicename LIKE 'SQL Server (%'")[0].v } catch {}
            $o.databases = @(& $q @"
SELECT d.name, d.recovery_model_desc AS recovery, d.is_auto_shrink_on AS autoShrink, d.is_auto_close_on AS autoClose,
  d.is_auto_update_stats_on AS autoStats, d.is_read_committed_snapshot_on AS rcsi, d.compatibility_level AS compat, d.log_reuse_wait_desc AS logWait,
  CAST(SUM(CASE WHEN f.type = 0 THEN f.size ELSE 0 END) * 8 / 1024 AS bigint) AS dataMB,
  CAST(SUM(CASE WHEN f.type = 1 THEN f.size ELSE 0 END) * 8 / 1024 AS bigint) AS logMB,
  MIN(CASE WHEN f.type = 0 THEN f.physical_name END) AS dataFile, MIN(CASE WHEN f.type = 1 THEN f.physical_name END) AS logFile,
  MAX(CASE WHEN f.type = 1 AND f.is_percent_growth = 1 THEN 1 ELSE 0 END) AS logPercentGrowth
FROM sys.databases d JOIN sys.master_files f ON f.database_id = d.database_id
WHERE d.database_id > 4 GROUP BY d.name, d.recovery_model_desc, d.is_auto_shrink_on, d.is_auto_close_on, d.is_auto_update_stats_on, d.is_read_committed_snapshot_on, d.compatibility_level, d.log_reuse_wait_desc
"@)
            try {
                $bk = @{}
                foreach ($row in @(& $q "SELECT database_name AS n, type AS t, MAX(backup_finish_date) AS d FROM msdb.dbo.backupset GROUP BY database_name, type")) { $bk["$($row.n)|$($row.t)"] = ([datetime]$row.d).ToString('o') }
                foreach ($db in $o.databases) { $db.lastFull = $bk["$($db.name)|D"]; $db.lastLog = $bk["$($db.name)|L"] }
            } catch {}
            foreach ($db in $o.databases) {
                $db.dataDrive = Get-DriveMedia ([string]$db.dataFile)
                $db.logDrive = Get-DriveMedia ([string]$db.logFile)
            }
        } catch {
            $o.error = $_.Exception.Message
        } finally { if ($cn) { $cn.Close() } }
        $sqlRes += $o
    }
    $result.mssql = $sqlRes

    # ---------------- PostgreSQL ----------------
    $pgRes = @()
    foreach ($s in ($services | Where-Object { $_.kind -eq 'postgres' })) {
        $o = @{ service = $s.name; state = $s.state; dataDir = $s.dataDir; version = $s.version; settings = @{} }
        if ($s.dataDir -and (Test-Path -LiteralPath $s.dataDir)) {
            $o.drive = Get-DriveMedia $s.dataDir
            $pv = Join-Path $s.dataDir 'PG_VERSION'
            if (Test-Path -LiteralPath $pv) { $o.version = ([IO.File]::ReadAllText($pv)).Trim() }
            foreach ($f in 'postgresql.conf', 'postgresql.auto.conf') {
                $fp = Join-Path $s.dataDir $f
                if (-not (Test-Path -LiteralPath $fp)) { continue }
                foreach ($line in [IO.File]::ReadAllLines($fp)) {
                    $l = ($line -replace '#.*$', '').Trim()
                    if ($l -match '^([A-Za-z_\.]+)\s*=?\s*(.+)$') { $o.settings[$Matches[1].ToLowerInvariant()] = $Matches[2].Trim().Trim("'") }
                }
            }
            $o.size = (Get-DirSize (Join-Path $s.dataDir 'base') 400000)
        } else { $o.error = 'data directory not found' }
        $pgRes += $o
    }
    $result.postgres = $pgRes
}

# ---------------- real disk speed of the drives with srvinfo / DBMS files ----------------
try {
    if ($probeTargets.Count -gt 0) {
        $sysL = ([string]$env:SystemDrive).Substring(0, 1).ToUpperInvariant()
        if ($probeTargets.ContainsKey($sysL)) { [void]$probeTargets[$sysL].writeDirs.Insert(0, [string]$env:TEMP) }
        $order = @($probeTargets.Keys | Sort-Object) | Select-Object -First 6
        $result.diskProbe = Invoke-DiskProbe @($order | ForEach-Object { $probeTargets[$_] })
    }
} catch { $result.errors += "diskProbe: $($_.Exception.Message)" }

$result.durationMs = [math]::Round($sw.Elapsed.TotalMilliseconds)
Write-JsonFile $result $OutFile
