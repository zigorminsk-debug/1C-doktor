# 1C-Doktor: full collection of system parameters that affect 1C:Enterprise 8 startup speed.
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

# Resolves junctions / symbolic links in any component of the path, so that
# C:\Users\name\AppData (with C:\Users -> D:\Users) maps to the real disk.
function Resolve-RealPath([string]$Path) {
    if (-not $Path) { return $Path }
    try {
        $full = [IO.Path]::GetFullPath($Path)
        if ($full.Length -gt 3) { $full = $full.TrimEnd('\') }
        for ($hop = 0; $hop -lt 8; $hop++) {
            $changed = $false
            $cur = $full
            while ($cur) {
                $it = Get-Item -LiteralPath $cur -Force -ErrorAction SilentlyContinue
                if ($it -and (@('Junction', 'SymbolicLink') -contains [string]$it.LinkType) -and $it.Target) {
                    $t = [string](@($it.Target)[0])
                    if ($t -match '^\\\?\?\\UNC\\') { $t = '\\' + $t.Substring(8) }
                    elseif ($t.StartsWith('\??\')) { $t = $t.Substring(4) }
                    if ($t -notmatch '^\\\\\?\\Volume') {
                        if (-not [IO.Path]::IsPathRooted($t)) { $t = Join-Path (Split-Path $cur -Parent) $t }
                        $rest = $full.Substring($cur.Length).TrimStart('\')
                        if ($rest) { $t = Join-Path $t $rest }
                        $full = [IO.Path]::GetFullPath($t)
                        if ($full.Length -gt 3) { $full = $full.TrimEnd('\') }
                        $changed = $true
                        break
                    }
                }
                $parent = Split-Path $cur -Parent
                if (-not $parent -or $parent -eq $cur) { break }
                $cur = $parent
            }
            if (-not $changed) { break }
        }
        return $full
    } catch { return $Path }
}

function Get-DirSize([string]$Path, [int]$MaxFiles = 400000) {
    $total = [int64]0
    $count = 0
    $truncated = $false
    $newest = [datetime]::MinValue
    if (-not (Test-Path -LiteralPath $Path -PathType Container)) { return @{ exists = $false; bytes = [int64]0; files = 0 } }
    $stack = New-Object System.Collections.Stack
    $stack.Push($Path)
    while ($stack.Count -gt 0) {
        $d = $stack.Pop()
        try {
            $di = New-Object IO.DirectoryInfo($d)
            foreach ($f in $di.GetFiles()) {
                $total += $f.Length
                $count++
                if ($f.LastWriteTime -gt $newest) { $newest = $f.LastWriteTime }
            }
            foreach ($s in $di.GetDirectories()) {
                if (-not ($s.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $stack.Push($s.FullName) }
            }
        } catch {}
        if ($count -gt $MaxFiles) { $truncated = $true; break }
    }
    $o = @{ exists = $true; bytes = $total; files = $count; truncated = $truncated }
    if ($newest -ne [datetime]::MinValue) { $o.newest = $newest.ToString('o') }
    return $o
}

$mediaMap = @{ '0' = 'Unspecified'; '3' = 'HDD'; '4' = 'SSD'; '5' = 'SCM' }
function Normalize-Media($v) {
    $s = [string]$v
    if ($mediaMap.ContainsKey($s)) { return $mediaMap[$s] }
    if (-not $s) { return 'Unspecified' }
    return $s
}

$inp = $null
try { $inp = [IO.File]::ReadAllText($InputFile) | ConvertFrom-Json } catch {}

# virtual machine detection and disk latency probe
. (Join-Path $PSScriptRoot 'storage.ps1')

$result = @{ schema = 1; timestamp = (Get-Date).ToString('o'); errors = @() }
$sw = [Diagnostics.Stopwatch]::StartNew()

# ---------------- OS / memory ----------------
try {
    $os = Get-CimInstance Win32_OperatingSystem
    $cs = Get-CimInstance Win32_ComputerSystem
    $boot = $os.LastBootUpTime
    $result.os = @{
        caption        = $os.Caption
        version        = $os.Version
        build          = $os.BuildNumber
        arch           = $os.OSArchitecture
        uptimeHours    = [math]::Round(((Get-Date) - $boot).TotalHours, 1)
        totalMemMB     = [math]::Round($os.TotalVisibleMemorySize / 1024)
        freeMemMB      = [math]::Round($os.FreePhysicalMemory / 1024)
        commitLimitMB  = [math]::Round($os.TotalVirtualMemorySize / 1024)
        commitFreeMB   = [math]::Round($os.FreeVirtualMemory / 1024)
        manufacturer   = $cs.Manufacturer
        model          = $cs.Model
        autoPagefile   = $cs.AutomaticManagedPagefile
        isVirtual      = ([string]$cs.Model -match 'Virtual|VMware|KVM|QEMU|HVM|Xen|VirtualBox') -or ([string]$cs.Manufacturer -match 'QEMU|Xen|innotek|VMware|Parallels')
    }
} catch { $result.errors += "os: $($_.Exception.Message)" }
try {
    $vmi = Get-VmInfo
    $result.vm = $vmi
    if ($result.os) {
        if ($vmi.isVirtual) { $result.os.isVirtual = $true }
        $result.os.hypervisor = [string]$vmi.hypervisor
    }
} catch { $result.errors += "vm: $($_.Exception.Message)" }
$isVm = [bool]($result.os -and $result.os.isVirtual)

try {
    $pf = @()
    foreach ($p in (Get-CimInstance Win32_PageFileUsage)) {
        $pf += @{ name = $p.Name; allocatedMB = $p.AllocatedBaseSize; currentMB = $p.CurrentUsage; peakMB = $p.PeakUsage }
    }
    $result.pagefile = $pf
} catch {}

try {
    $mods = @()
    foreach ($m in (Get-CimInstance Win32_PhysicalMemory)) {
        $mods += @{ capacityMB = [math]::Round($m.Capacity / 1MB); speed = $m.Speed; configuredSpeed = $m.ConfiguredClockSpeed }
    }
    $result.memoryModules = $mods
} catch {}

# ---------------- CPU ----------------
try {
    $cpus = @(Get-CimInstance Win32_Processor)
    $cores = 0; $logical = 0
    foreach ($c in $cpus) { $cores += [int]$c.NumberOfCores; $logical += [int]$c.NumberOfLogicalProcessors }
    $result.cpu = @{
        name         = ([string]$cpus[0].Name).Trim()
        sockets      = $cpus.Count
        cores        = $cores
        logical      = $logical
        maxClockMHz  = $cpus[0].MaxClockSpeed
        curClockMHz  = $cpus[0].CurrentClockSpeed
        loadPercent  = $cpus[0].LoadPercentage
    }
    try {
        $perf = Get-CimInstance Win32_PerfFormattedData_Counters_ProcessorInformation -Filter "Name='_Total'" -OperationTimeoutSec 20
        if ($perf -and $perf.PercentProcessorPerformance) { $result.cpu.performancePercent = [int]$perf.PercentProcessorPerformance }
    } catch {}
} catch { $result.errors += "cpu: $($_.Exception.Message)" }

# ---------------- disks ----------------
$diskByLetter = @{}
try {
    $physical = @{}
    foreach ($pd in (Get-PhysicalDisk -ErrorAction SilentlyContinue)) {
        $physical[[string]$pd.DeviceId] = @{ media = (Normalize-Media $pd.MediaType); bus = [string]$pd.BusType; model = $pd.FriendlyName; health = [string]$pd.HealthStatus }
    }
    $disks = @()
    foreach ($ld in (Get-CimInstance Win32_LogicalDisk)) {
        if (@(2, 3, 4) -notcontains [int]$ld.DriveType) { continue }
        $letter = ([string]$ld.DeviceID).Substring(0, 1)
        $d = @{
            letter    = $letter
            type      = $(switch ([int]$ld.DriveType) { 2 { 'removable' } 3 { 'local' } 4 { 'network' } default { 'other' } })
            fs        = $ld.FileSystem
            sizeGB    = [math]::Round($ld.Size / 1GB, 1)
            freeGB    = [math]::Round($ld.FreeSpace / 1GB, 1)
            media     = 'Unspecified'
            bus       = ''
            remote    = $ld.ProviderName
        }
        if ($d.type -ne 'network') {
            try {
                $part = Get-Partition -DriveLetter $letter -ErrorAction Stop | Select-Object -First 1
                $d.diskNumber = [int]$part.DiskNumber
                $info = $physical[[string]$part.DiskNumber]
                if ($info) {
                    $d.media = $info.media; $d.bus = $info.bus; $d.model = $info.model; $d.health = $info.health
                    # Inside a VM the media type is reported by the virtual controller, not by the real storage:
                    # Hyper-V says Unspecified, VMware/KVM usually HDD even on SSD/NVMe. Do not trust it there.
                    $d.virtual = (($isVm -and $d.bus -ne 'USB') -or ([string]$d.model -match $script:VirtualDiskModel))
                    $d.mediaReported = $d.media
                    if (-not $d.virtual -and $d.media -eq 'Unspecified' -and $d.bus -eq 'NVMe') { $d.media = 'SSD' }
                }
            } catch {}
        }
        if ($d.type -eq 'local' -and $null -eq $d.virtual) { $d.virtual = $isVm }
        $disks += $d
        $diskByLetter[$letter.ToUpperInvariant()] = $d
    }
    $result.disks = $disks
    $result.systemDrive = ([string]$env:SystemDrive).Substring(0, 1)
} catch { $result.errors += "disks: $($_.Exception.Message)" }

# ---------------- power plan ----------------
try {
    $pp = @{ guid = $null; name = $null; overlay = $null }
    try {
        $plan = Get-CimInstance -Namespace 'root\cimv2\power' -ClassName Win32_PowerPlan -Filter 'IsActive=True'
        if ($plan) {
            $pp.name = $plan.ElementName
            if ([string]$plan.InstanceID -match '\{([0-9a-fA-F-]{36})\}') { $pp.guid = $Matches[1].ToLowerInvariant() }
        }
    } catch {}
    if (-not $pp.guid) {
        $out = (& powercfg.exe /getactivescheme) -join ' '
        if ($out -match '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})') { $pp.guid = $Matches[1].ToLowerInvariant() }
    }
    try {
        $ov = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Power\User\PowerSchemes' -ErrorAction Stop
        if ($ov.ActiveOverlayAcPowerScheme) { $pp.overlay = ([string]$ov.ActiveOverlayAcPowerScheme).ToLowerInvariant() }
    } catch {}
    try {
        $bat = Get-CimInstance Win32_Battery
        $pp.hasBattery = [bool]$bat
        if ($bat) {
            $b0 = @($bat)[0]
            $pp.onBattery = ([int]$b0.BatteryStatus -eq 1)
            $pp.batteryPercent = [int]$b0.EstimatedChargeRemaining
        }
    } catch {}
    $result.power = $pp
} catch {}

# ---------------- antivirus ----------------
try {
    $av = @{ defender = $null; products = @() }
    try {
        $mp = Get-MpComputerStatus -ErrorAction Stop
        $def = @{
            realtime        = [bool]$mp.RealTimeProtectionEnabled
            serviceEnabled  = [bool]$mp.AMServiceEnabled
            ioav            = [bool]$mp.IoavProtectionEnabled
            behavior        = [bool]$mp.BehaviorMonitorEnabled
            exclusionsReadable = $true
            exclusionPath   = @()
            exclusionProcess = @()
        }
        try {
            $pref = Get-MpPreference -ErrorAction Stop
            $ep = @($pref.ExclusionPath | Where-Object { $_ })
            $epr = @($pref.ExclusionProcess | Where-Object { $_ })
            if (($ep.Count -gt 0 -and ([string]$ep[0]) -like 'N/A*') -or ($epr.Count -gt 0 -and ([string]$epr[0]) -like 'N/A*')) {
                $def.exclusionsReadable = $false
            } else {
                $def.exclusionPath = $ep
                $def.exclusionProcess = $epr
            }
        } catch { $def.exclusionsReadable = $false }
        $av.defender = $def
    } catch {}
    try {
        foreach ($p in (Get-CimInstance -Namespace 'root\SecurityCenter2' -ClassName AntiVirusProduct -ErrorAction Stop)) {
            $state = [int]$p.productState
            $av.products += @{
                name    = $p.displayName
                state   = $state
                enabled = ((($state -shr 12) -band 0xF) -eq 1)
                exe     = $p.pathToSignedProductExe
            }
        }
    } catch {}
    $result.antivirus = $av
} catch {}

# ---------------- network ----------------
try {
    $ads = @()
    foreach ($a in (Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' })) {
        $ads += @{
            name      = $a.Name
            desc      = $a.InterfaceDescription
            speedBps  = [int64]$a.ReceiveLinkSpeed
            media     = [string]$a.PhysicalMediaType
            wireless  = (([string]$a.PhysicalMediaType -match '802\.11|Wireless') -or ([string]$a.InterfaceDescription -match 'Wi-?Fi|Wireless|802\.11'))
            virtual   = [bool]$a.Virtual
        }
    }
    $result.network = @{ adapters = $ads }
} catch {}

# ---------------- 1C caches ----------------
$guidRe = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
$caches = @()
foreach ($root in @("$env:APPDATA\1C\1cv8", "$env:LOCALAPPDATA\1C\1cv8")) {
    $entry = @{ root = $root; real = (Resolve-RealPath $root); exists = (Test-Path -LiteralPath $root); dirs = @(); bytes = [int64]0; files = 0 }
    foreach ($d in (Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue)) {
        if ($d.Name -notmatch $guidRe) { continue }
        $s = Get-DirSize $d.FullName
        $entry.dirs += @{ id = $d.Name.ToLowerInvariant(); path = $d.FullName; bytes = $s.bytes; files = $s.files; modified = $d.LastWriteTime.ToString('o') }
        $entry.bytes += $s.bytes
        $entry.files += $s.files
    }
    $caches += $entry
}
$result.caches = $caches

# ---------------- temp ----------------
try {
    $t = Get-DirSize $env:TEMP 200000
    $t.path = $env:TEMP
    $t.real = Resolve-RealPath $env:TEMP
    $result.temp = $t
} catch {}

# ---------------- where 1C files physically live ----------------
try {
    $loc = @{
        profile      = @{ path = $env:USERPROFILE; real = (Resolve-RealPath $env:USERPROFILE) }
        appData      = @{ path = $env:APPDATA; real = (Resolve-RealPath $env:APPDATA) }
        localAppData = @{ path = $env:LOCALAPPDATA; real = (Resolve-RealPath $env:LOCALAPPDATA) }
        temp         = @{ path = $env:TEMP; real = (Resolve-RealPath $env:TEMP) }
        platform     = @()
    }
    if ($inp -and $inp.platformPaths) {
        foreach ($pp in $inp.platformPaths) { $loc.platform += @{ path = [string]$pp; real = (Resolve-RealPath ([string]$pp)) } }
    }
    $result.locations = $loc
} catch { $result.errors += "locations: $($_.Exception.Message)" }

# ---------------- tech log directories ----------------
$techLogDirs = @()
if ($inp -and $inp.techLogDirs) {
    foreach ($tl in $inp.techLogDirs) {
        $s = Get-DirSize ([string]$tl) 300000
        $s.path = [string]$tl
        $techLogDirs += $s
    }
}
$result.techLogDirs = $techLogDirs

# ---------------- infobases ----------------
function Resolve-DriveInfo([string]$path) {
    $o = @{ unc = $false; letter = $null; drive = $null }
    if ($path -match '^\\\\') { $o.unc = $true; return $o }
    if ($path -match '^([A-Za-z]):') {
        $o.letter = $Matches[1].ToUpperInvariant()
        if ($diskByLetter.ContainsKey($o.letter)) { $o.drive = $diskByLetter[$o.letter] }
    }
    return $o
}

function Test-Tcp([string]$hostName, [int]$port, [int]$timeoutMs = 3000) {
    $c = New-Object Net.Sockets.TcpClient
    try {
        $sw2 = [Diagnostics.Stopwatch]::StartNew()
        $ar = $c.BeginConnect($hostName, $port, $null, $null)
        if (-not $ar.AsyncWaitHandle.WaitOne($timeoutMs)) { return @{ ok = $false; ms = $null; error = 'timeout' } }
        $c.EndConnect($ar)
        return @{ ok = $true; ms = [math]::Round($sw2.Elapsed.TotalMilliseconds, 1) }
    } catch {
        return @{ ok = $false; ms = $null; error = $_.Exception.InnerException.Message }
    } finally { $c.Close() }
}

$bases = @()
if ($inp -and $inp.bases) {
    foreach ($b in $inp.bases) {
        $r = @{ id = [string]$b.id; name = [string]$b.name; type = [string]$b.type }
        if ($b.type -eq 'file') {
            $p = [string]$b.path
            $r.path = $p
            $r.exists = (Test-Path -LiteralPath $p -PathType Container)
            $di = Resolve-DriveInfo $p
            $r.unc = $di.unc
            $r.letter = $di.letter
            $r.drive = $di.drive
            if ($r.exists) {
                $cd = Join-Path $p '1Cv8.1CD'
                if (Test-Path -LiteralPath $cd) {
                    $fi = Get-Item -LiteralPath $cd
                    $r.cdSize = [int64]$fi.Length
                    $r.cdModified = $fi.LastWriteTime.ToString('o')
                    $r.cdFragments = $null
                }
                $logDir = Join-Path $p '1Cv8Log'
                $r.log = Get-DirSize $logDir 100000
                $r.lockFile = (Test-Path -LiteralPath (Join-Path $p '1Cv8tmp.1CD'))
                if ($r.unc -and $b.full) {
                    try {
                        $sw3 = [Diagnostics.Stopwatch]::StartNew()
                        [void](Get-ChildItem -LiteralPath $p -ErrorAction Stop | Select-Object -First 5)
                        $r.listMs = [math]::Round($sw3.Elapsed.TotalMilliseconds, 1)
                    } catch {}
                }
            }
            if ($r.unc -and $b.full -and $p -match '^\\\\([^\\]+)\\') {
                $h = $Matches[1]
                $r.host = $h
                $r.tcp445 = Test-Tcp $h 445 3000
            }
        } elseif ($b.type -eq 'server') {
            $srv = [string]$b.server
            $first = ($srv -split '[,;]')[0].Trim()
            $port = 1541
            $h = $first
            if ($first -match '^tcp://') { $first = $first.Substring(6) }
            if ($first -match '^\[(.+)\](?::(\d+))?$') { $h = $Matches[1]; if ($Matches[2]) { $port = [int]$Matches[2] } }
            elseif ($first -match '^([^:]+):(\d+)$') { $h = $Matches[1]; $port = [int]$Matches[2] }
            else { $h = $first }
            $r.host = $h
            $r.port = $port
            $r.ref = [string]$b.ref
            # DNS
            try {
                $sw4 = [Diagnostics.Stopwatch]::StartNew()
                $addrs = [Net.Dns]::GetHostAddresses($h)
                $r.dnsMs = [math]::Round($sw4.Elapsed.TotalMilliseconds, 1)
                $r.addresses = @($addrs | ForEach-Object { $_.IPAddressToString })
            } catch { $r.dnsError = $_.Exception.InnerException.Message }
            # ping
            try {
                $ping = New-Object Net.NetworkInformation.Ping
                $times = @(); $lost = 0
                for ($i = 0; $i -lt 5; $i++) {
                    try {
                        $rep = $ping.Send($h, 1000)
                        if ($rep.Status -eq 'Success') { $times += [int]$rep.RoundtripTime } else { $lost++ }
                    } catch { $lost++ }
                }
                $r.ping = @{ sent = 5; lost = $lost; times = $times }
                if ($times.Count -gt 0) {
                    $r.ping.avg = [math]::Round((($times | Measure-Object -Average).Average), 1)
                    $r.ping.max = ($times | Measure-Object -Maximum).Maximum
                }
            } catch {}
            # TCP to agent/manager port
            $tcp = @()
            for ($i = 0; $i -lt 3; $i++) { $tcp += (Test-Tcp $h $port 3000) }
            $r.tcp = $tcp
            # localhost server?
            $r.isLocal = ($h -ieq 'localhost') -or ($h -eq '127.0.0.1') -or ($h -ieq $env:COMPUTERNAME) -or ($h -eq '.')
        } elseif ($b.type -eq 'web') {
            $r.url = [string]$b.url
            try {
                $u = New-Object Uri([string]$b.url)
                $r.host = $u.Host
                $p = $u.Port
                $r.tcp = @((Test-Tcp $u.Host $p 3000))
            } catch {}
        }
        $bases += $r
    }
}
$result.bases = $bases

# ---------------- running processes snapshot ----------------
try {
    $top = @()
    foreach ($pr in (Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 8)) {
        $top += @{ name = $pr.ProcessName; pid = $pr.Id; wsMB = [math]::Round($pr.WorkingSet64 / 1MB) }
    }
    $result.topMemory = $top
    $result.processCount = @(Get-Process).Count
} catch {}

try { $result.startupItems = @(Get-CimInstance Win32_StartupCommand).Count } catch {}

try {
    $ws = Get-Service -Name 'WSearch' -ErrorAction SilentlyContinue
    $sm = Get-Service -Name 'SysMain' -ErrorAction SilentlyContinue
    $result.servicesState = @{
        wsearch = $(if ($ws) { [string]$ws.Status } else { $null })
        sysmain = $(if ($sm) { [string]$sm.Status } else { $null })
    }
} catch {}

# ======================================================================
# Extra checks (v1.1): printer, proxy/WPAD, time, network folders, SMB,
# event logs, SMART/TRIM, memory modules, sessions, Defender CFA
# ======================================================================
function Get-NtpOffset([string]$server) {
    $udp = New-Object Net.Sockets.UdpClient
    try {
        $udp.Client.ReceiveTimeout = 2000
        $udp.Connect($server, 123)
        $req = New-Object byte[] 48
        $req[0] = 0x1B
        $t1 = [DateTime]::UtcNow
        [void]$udp.Send($req, 48)
        $ep = New-Object Net.IPEndPoint([Net.IPAddress]::Any, 0)
        $resp = $udp.Receive([ref]$ep)
        $t4 = [DateTime]::UtcNow
        if ($resp.Length -lt 48) { return @{ server = $server; ok = $false; error = 'short reply' } }
        $epoch = New-Object DateTime 1900, 1, 1, 0, 0, 0, ([DateTimeKind]::Utc)
        $stamps = @()
        foreach ($o in @(32, 40)) {
            $int = [double]0; $frac = [double]0
            for ($i = 0; $i -lt 4; $i++) { $int = $int * 256 + $resp[$o + $i]; $frac = $frac * 256 + $resp[$o + 4 + $i] }
            $stamps += $epoch.AddMilliseconds($int * 1000 + $frac * 1000 / 4294967296)
        }
        $t2 = $stamps[0]; $t3 = $stamps[1]
        if ($t2.Year -lt 2000) { return @{ server = $server; ok = $false; error = 'no time in reply' } }
        $offset = (($t2 - $t1).TotalMilliseconds + ($t3 - $t4).TotalMilliseconds) / 2
        $rtt = ($t4 - $t1).TotalMilliseconds - ($t3 - $t2).TotalMilliseconds
        return @{ server = $server; ok = $true; offsetMs = [math]::Round($offset); rttMs = [math]::Round($rtt) }
    } catch {
        return @{ server = $server; ok = $false; error = $_.Exception.Message }
    } finally { $udp.Close() }
}

function Get-HostFromUnc([string]$p) {
    if ($p -match '^\\\\([^\\]+)') { return $Matches[1] }
    return $null
}

# ---------------- default printer ----------------
try {
    $sw3 = [Diagnostics.Stopwatch]::StartNew()
    $printers = @(Get-CimInstance Win32_Printer -OperationTimeoutSec 20)
    $listMs = [math]::Round($sw3.Elapsed.TotalMilliseconds)
    $def = $printers | Where-Object { $_.Default } | Select-Object -First 1
    $pinfo = @{ count = $printers.Count; listMs = $listMs; default = $null }
    if ($def) {
        $d = @{
            name = [string]$def.Name; network = [bool]$def.Network; offline = [bool]$def.WorkOffline
            status = [int]$def.PrinterStatus; errorState = [int]$def.DetectedErrorState; port = [string]$def.PortName
            server = [string]$def.ServerName; driver = [string]$def.DriverName
        }
        $target = $null; $tport = 0
        if ($d.server) { $target = $d.server.TrimStart('\'); $tport = 445 }
        elseif ($d.name -match '^\\\\([^\\]+)\\') { $target = $Matches[1]; $tport = 445 }
        else {
            $pp = Get-CimInstance Win32_TCPIPPrinterPort -Filter ("Name='" + ($d.port -replace "'", "''") + "'") -OperationTimeoutSec 10
            if ($pp -and $pp.HostAddress) { $target = [string]$pp.HostAddress; $tport = $(if ($pp.PortNumber) { [int]$pp.PortNumber } else { 9100 }) }
        }
        if ($target) { $d.target = $target; $d.targetPort = $tport; $d.reach = Test-Tcp $target $tport 2000 }
        $pinfo.default = $d
    }
    $result.printers = $pinfo
} catch { $result.errors += "printers: $($_.Exception.Message)" }

# ---------------- proxy / WPAD ----------------
try {
    $isk = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
    $is = Get-ItemProperty $isk -ErrorAction SilentlyContinue
    $px = @{
        enabled = [bool]($is.ProxyEnable); server = [string]$is.ProxyServer; bypass = [string]$is.ProxyOverride
        autoConfigUrl = [string]$is.AutoConfigURL; autoDetect = $null; winhttp = $null
    }
    $dcs = (Get-ItemProperty "$isk\Connections" -ErrorAction SilentlyContinue).DefaultConnectionSettings
    if ($dcs -and $dcs.Length -gt 8) { $px.autoDetect = [bool]($dcs[8] -band 8) }
    $wh = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Internet Settings\Connections' -ErrorAction SilentlyContinue).WinHttpSettings
    if ($wh -and $wh.Length -ge 16) {
        $flags = [BitConverter]::ToInt32($wh, 8)
        $len = [BitConverter]::ToInt32($wh, 12)
        $wp = ''
        if ($len -gt 0 -and $wh.Length -ge 16 + $len) { $wp = [Text.Encoding]::ASCII.GetString($wh, 16, $len) }
        $px.winhttp = @{ proxy = $wp; direct = (($flags -band 2) -eq 0) }
    }
    if ($px.enabled -and $px.server) {
        $first = ($px.server -split ';')[0] -replace '^[a-z]+=', ''
        $hp = $first -split ':'
        if ($hp.Count -ge 2) { $px.serverReach = Test-Tcp $hp[0] ([int]$hp[1]) 2000 }
    }
    if ($px.autoConfigUrl -match '^[a-z]+://([^/:]+)(:(\d+))?') {
        $pport = $(if ($Matches[3]) { [int]$Matches[3] } elseif ($px.autoConfigUrl -like 'https*') { 443 } else { 80 })
        $px.pacReach = Test-Tcp $Matches[1] $pport 2000
    }
    if ($px.autoDetect) {
        $sw4 = [Diagnostics.Stopwatch]::StartNew()
        try { $a = [Net.Dns]::GetHostAddresses('wpad'); $px.wpad = @{ found = ($a.Count -gt 0); ms = [math]::Round($sw4.Elapsed.TotalMilliseconds) } }
        catch { $px.wpad = @{ found = $false; ms = [math]::Round($sw4.Elapsed.TotalMilliseconds) } }
    }
    $result.proxy = $px
} catch { $result.errors += "proxy: $($_.Exception.Message)" }

# ---------------- time synchronization ----------------
try {
    $refs = New-Object System.Collections.ArrayList
    if ($inp -and $inp.timeRefs) { foreach ($r in $inp.timeRefs) { if ($r) { [void]$refs.Add([string]$r) } } }
    if ($env:LOGONSERVER) {
        $ls = $env:LOGONSERVER.TrimStart('\')
        if ($ls -and $ls -ne $env:COMPUTERNAME) { [void]$refs.Add($ls) }
    }
    [void]$refs.Add('time.windows.com')
    $tinfo = @{ checks = @(); service = $null; domain = $null }
    try { $tinfo.service = [string](Get-Service W32Time -ErrorAction Stop).Status } catch {}
    try { $tinfo.domain = [bool](Get-CimInstance Win32_ComputerSystem).PartOfDomain } catch {}
    foreach ($r in ($refs | Select-Object -Unique | Select-Object -First 3)) {
        $n = Get-NtpOffset $r
        $tinfo.checks += $n
        if ($n.ok) { break }
    }
    if ($tinfo.domain) {
        $dcName = $null
        if ($env:LOGONSERVER) { $dcName = $env:LOGONSERVER.TrimStart('\') }
        if ($dcName -and $dcName -ne $env:COMPUTERNAME) {
            $t = Test-Tcp $dcName 389 2000
            $tinfo.dc = @{ name = $dcName; ok = [bool]$t.ok; ms = $t.ms; error = $t.error }
        } else {
            $tinfo.dc = @{ name = $dcName; ok = $false; cached = $true }
        }
    }
    $result.time = $tinfo
} catch { $result.errors += "time: $($_.Exception.Message)" }

# ---------------- network folders: mapped drives and UNC paths used by 1C ----------------
try {
    $maps = @()
    $seenMap = @{}
    try {
        foreach ($m in (Get-SmbMapping -ErrorAction Stop)) {
            $l = ([string]$m.LocalPath).TrimEnd(':').ToUpperInvariant()
            $seenMap[$l] = $true
            $maps += @{ letter = $l; remote = [string]$m.RemotePath; status = [string]$m.Status }
        }
    } catch {}
    foreach ($k in (Get-ChildItem 'HKCU:\Network' -ErrorAction SilentlyContinue)) {
        $l = ([string]$k.PSChildName).ToUpperInvariant()
        if ($seenMap.ContainsKey($l)) { continue }
        $rp = (Get-ItemProperty $k.PSPath -ErrorAction SilentlyContinue).RemotePath
        $maps += @{ letter = $l; remote = [string]$rp; status = 'Persistent' }
    }
    $servers = @{}
    foreach ($m in $maps) {
        $h = Get-HostFromUnc $m.remote
        if ($h) {
            if (-not $servers.ContainsKey($h)) { $servers[$h] = Test-Tcp $h 445 2000 }
            $m.server = $h; $m.reach = $servers[$h]
        }
    }
    $uncs = @()
    if ($inp -and $inp.uncPaths) {
        foreach ($u in ($inp.uncPaths | Select-Object -First 20)) {
            $h = Get-HostFromUnc ([string]$u.path)
            if (-not $h) { continue }
            if (-not $servers.ContainsKey($h)) { $servers[$h] = Test-Tcp $h 445 2000 }
            $uncs += @{ path = [string]$u.path; source = [string]$u.source; server = $h; reach = $servers[$h] }
        }
    }
    $result.netFolders = @{ mapped = $maps; unc = $uncs }
} catch { $result.errors += "netFolders: $($_.Exception.Message)" }

# ---------------- SMB client and offline files ----------------
try {
    $smb = @{}
    try {
        $sc = Get-SmbClientConfiguration -ErrorAction Stop
        $smb.requireSigning = [bool]$sc.RequireSecuritySignature
        $smb.bandwidthThrottling = [bool]$sc.EnableBandwidthThrottling
        $smb.largeMtu = [bool]$sc.EnableLargeMtu
        $smb.insecureGuest = [bool]$sc.EnableInsecureGuestLogons
        $smb.dirCacheSec = [int]$sc.DirectoryCacheLifetime
        $smb.fileInfoCacheSec = [int]$sc.FileInfoCacheLifetime
        $smb.fileNotFoundCacheSec = [int]$sc.FileNotFoundCacheLifetime
    } catch { $smb.error = $_.Exception.Message }
    $s1 = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\mrxsmb10' -ErrorAction SilentlyContinue).Start
    $smb.smb1Client = $(if ($null -eq $s1) { $false } else { [int]$s1 -ne 4 })
    try {
        $ofc = Get-CimInstance Win32_OfflineFilesCache -ErrorAction Stop
        $smb.offlineFiles = @{ enabled = [bool]$ofc.Enabled; active = [bool]$ofc.Active }
    } catch {}
    $result.smb = $smb
} catch { $result.errors += "smb: $($_.Exception.Message)" }

# ---------------- 1C server version via RAS (if rac.exe and RAS are available) ----------------
try {
    if ($inp -and $inp.rac -and $inp.rac.exe -and $inp.rac.host -and (Test-Path -LiteralPath ([string]$inp.rac.exe))) {
        $rh = [string]$inp.rac.host
        $rinfo = @{ host = $rh; port = 1545; reach = (Test-Tcp $rh 1545 2000) }
        if ($rinfo.reach.ok) {
            $psi = New-Object Diagnostics.ProcessStartInfo
            $psi.FileName = [string]$inp.rac.exe
            $psi.Arguments = 'agent version ' + $rh + ':1545'
            $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.CreateNoWindow = $true
            $pr = [Diagnostics.Process]::Start($psi)
            $outTask = $pr.StandardOutput.ReadToEndAsync()
            if ($pr.WaitForExit(10000)) {
                $out = $outTask.Result
                if ($out -match '(\d+\.\d+\.\d+\.\d+)') { $rinfo.version = $Matches[1] } else { $rinfo.raw = $out.Trim() }
            } else { try { $pr.Kill() } catch {}; $rinfo.error = 'timeout' }
        }
        $result.serverVersion = $rinfo
    }
} catch { $result.errors += "rac: $($_.Exception.Message)" }

# ---------------- Windows event logs (last 7 days) ----------------
try {
    $since = (Get-Date).AddDays(-7)
    $ev = @{ days = 7; onecCrashes = @(); onecHangs = @(); disk = @(); whea = 0; unexpectedShutdowns = 0; lowMemory = 0; readable = $true }
    try {
        foreach ($e in (Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = 'Application Error', 'Application Hang'; StartTime = $since } -MaxEvents 400 -ErrorAction Stop)) {
            $app = [string]$e.Properties[0].Value
            if ($app -notmatch '^1cv8') { continue }
            $item = @{ time = $e.TimeCreated.ToString('o'); app = $app }
            if ($e.Id -eq 1000) {
                try { $item.module = [string]$e.Properties[3].Value } catch {}
                try { $item.code = [string]$e.Properties[6].Value } catch {}
                if ($ev.onecCrashes.Count -lt 20) { $ev.onecCrashes += $item }
            } elseif ($e.Id -eq 1002) {
                if ($ev.onecHangs.Count -lt 20) { $ev.onecHangs += $item }
            }
        }
    } catch { if ([string]$_.FullyQualifiedErrorId -notmatch 'NoMatchingEventsFound') { $ev.readable = $false; $ev.readError = $_.Exception.Message } }
    $diskGroups = @{}
    try {
        foreach ($e in (Get-WinEvent -FilterHashtable @{ LogName = 'System'; Id = 7, 11, 51, 55, 129, 153, 157; StartTime = $since } -MaxEvents 500 -ErrorAction Stop)) {
            $prov = [string]$e.ProviderName
            if ($prov -notmatch '^(disk|Ntfs|Microsoft-Windows-Ntfs|stornvme|storahci|iaStor.*|nvme.*|volmgr|partmgr|atapi|storport|Microsoft-Windows-StorPort)$') { continue }
            $key = "$prov/$($e.Id)"
            if (-not $diskGroups.ContainsKey($key)) { $diskGroups[$key] = @{ provider = $prov; id = $e.Id; count = 0; last = $null } }
            $diskGroups[$key].count++
            if (-not $diskGroups[$key].last) { $diskGroups[$key].last = $e.TimeCreated.ToString('o') }
        }
    } catch {}
    $ev.disk = @($diskGroups.Values)
    try { $ev.whea = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Microsoft-Windows-WHEA-Logger'; StartTime = $since } -MaxEvents 200 -ErrorAction Stop).Count } catch {}
    try { $ev.unexpectedShutdowns = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Microsoft-Windows-Kernel-Power'; Id = 41; StartTime = $since } -MaxEvents 50 -ErrorAction Stop).Count } catch {}
    try { $ev.lowMemory = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Microsoft-Windows-Resource-Exhaustion-Detector'; Id = 2004; StartTime = $since } -MaxEvents 50 -ErrorAction Stop).Count } catch {}
    $result.events = $ev
} catch { $result.errors += "events: $($_.Exception.Message)" }

# ---------------- SMART / reliability, TRIM ----------------
try {
    $sm = @{ access = $true; disks = @(); failurePredicted = $null }
    try {
        foreach ($pd in (Get-PhysicalDisk -ErrorAction Stop)) {
            $o = @{ id = [string]$pd.DeviceId; model = [string]$pd.FriendlyName; media = (Normalize-Media $pd.MediaType); health = [string]$pd.HealthStatus; opStatus = (@($pd.OperationalStatus) -join ',') }
            try {
                $rc = $pd | Get-StorageReliabilityCounter -ErrorAction Stop
                if ($rc) {
                    $o.wear = $rc.Wear; $o.temperature = $rc.Temperature; $o.readErrorsUncorrected = $rc.ReadErrorsUncorrected
                    $o.readErrorsTotal = $rc.ReadErrorsTotal; $o.writeErrorsUncorrected = $rc.WriteErrorsUncorrected; $o.powerOnHours = $rc.PowerOnHours
                }
            } catch { $sm.access = $false }
            $sm.disks += $o
        }
    } catch {}
    try {
        $fp = @(Get-CimInstance -Namespace root\wmi -ClassName MSStorageDriver_FailurePredictStatus -ErrorAction Stop)
        $sm.failurePredicted = [bool]($fp | Where-Object { $_.PredictFailure })
    } catch {}
    try {
        $fs = (& fsutil behavior query DisableDeleteNotify 2>$null) -join "`n"
        if ($fs -match 'NTFS\s+DisableDeleteNotify\s*=\s*(\d)') { $sm.trimDisabled = ($Matches[1] -eq '1') }
        elseif ($fs -match 'DisableDeleteNotify\s*=\s*(\d)') { $sm.trimDisabled = ($Matches[1] -eq '1') }
    } catch {}
    $result.smart = $sm
} catch { $result.errors += "smart: $($_.Exception.Message)" }

# ---------------- memory modules ----------------
try {
    $mods = @()
    foreach ($mm in (Get-CimInstance Win32_PhysicalMemory -OperationTimeoutSec 15)) {
        $mods += @{ sizeMB = [math]::Round($mm.Capacity / 1MB); speed = [int]$mm.Speed; configured = [int]$mm.ConfiguredClockSpeed; slot = [string]$mm.DeviceLocator; bank = [string]$mm.BankLabel }
    }
    $slots = $null
    try { $slots = [int](@(Get-CimInstance Win32_PhysicalMemoryArray | Where-Object { $_.Use -eq 3 }) | Measure-Object -Property MemoryDevices -Sum).Sum } catch {}
    $result.memoryModules = @{ modules = $mods; slots = $slots }
} catch { $result.errors += "memory: $($_.Exception.Message)" }

# ---------------- sessions: RDP / terminal server ----------------
try {
    $sess = @{ name = [string]$env:SESSIONNAME; rdp = ([string]$env:SESSIONNAME -like 'RDP-*'); users = $null; onecProcs = 0; onecWsMB = 0 }
    try {
        $q = @(& quser 2>$null)
        if ($q.Count -gt 1) { $sess.users = $q.Count - 1 }
    } catch {}
    foreach ($p in (Get-Process -Name '1cv8', '1cv8c', '1cv8s' -ErrorAction SilentlyContinue)) { $sess.onecProcs++; $sess.onecWsMB += [math]::Round($p.WorkingSet64 / 1MB) }
    try {
        $ts = Get-CimInstance -Namespace root\cimv2\TerminalServices -ClassName Win32_TerminalServiceSetting -ErrorAction Stop
        if ($ts) { $sess.terminalServer = ([int]$ts.TerminalServerMode -eq 1) }
    } catch {}
    $result.sessions = $sess
} catch { $result.errors += "sessions: $($_.Exception.Message)" }

# ---------------- Defender: controlled folder access ----------------
try {
    $mp = Get-MpPreference -ErrorAction Stop
    $result.defenderExtra = @{ controlledFolderAccess = [int]$mp.EnableControlledFolderAccess; allowedApps = @($mp.ControlledFolderAccessAllowedApplications | Where-Object { $_ }) }
} catch {}

# ---------------- Windows Search indexing of 1C folders ----------------
try {
    $ix = @{ service = $null; rules = @(); paths = @() }
    $svc = Get-Service -Name WSearch -ErrorAction SilentlyContinue
    if ($svc) { $ix.service = [string]$svc.Status; $ix.startType = [string]$svc.StartType }
    $rk = 'HKLM:\SOFTWARE\Microsoft\Windows Search\CrawlScopeManager\Windows\SystemIndex'
    foreach ($kind in 'DefaultRules', 'WorkingSetRules') {
        foreach ($k in (Get-ChildItem -Path "$rk\$kind" -ErrorAction SilentlyContinue)) {
            $v = Get-ItemProperty -LiteralPath $k.PSPath -ErrorAction SilentlyContinue
            if ($v -and $v.URL) { $ix.rules += @{ url = [string]$v.URL; include = ([int]$v.Include -eq 1); kind = $kind } }
        }
    }
    $cand = New-Object System.Collections.ArrayList
    if ($inp -and $inp.indexPaths) { foreach ($x in ($inp.indexPaths | Select-Object -First 20)) { [void]$cand.Add(@{ path = [string]$x.path; role = [string]$x.role }) } }
    [void]$cand.Add(@{ path = "$env:LOCALAPPDATA\1C\1cv8"; role = 'cache' })
    [void]$cand.Add(@{ path = "$env:APPDATA\1C\1cv8"; role = 'settings' })
    foreach ($c in $cand) {
        $o = @{ path = $c.path; role = $c.role; exists = $false; notIndexed = $null }
        if ($c.path -notlike '\\*' -and (Test-Path -LiteralPath $c.path -PathType Container)) {
            $o.exists = $true
            try {
                $di = Get-Item -LiteralPath $c.path -Force
                $o.notIndexed = [bool]($di.Attributes -band [IO.FileAttributes]::NotContentIndexed)
                $o.real = Resolve-RealPath $c.path
            } catch {}
        }
        $ix.paths += $o
    }
    $result.searchIndex = $ix
} catch { $result.errors += "searchIndex: $($_.Exception.Message)" }

# ---------------- IFEO / exploit protection for 1C executables ----------------
try {
    $ep = @{ ifeo = @(); system = $null }
    $ifeoRoot = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Image File Execution Options'
    foreach ($exe in '1cv8.exe', '1cv8c.exe', '1cv8s.exe', '1cestart.exe', 'ragent.exe', 'rphost.exe', 'rmngr.exe') {
        $v = Get-ItemProperty -LiteralPath "$ifeoRoot\$exe" -ErrorAction SilentlyContinue
        if (-not $v) { continue }
        $names = @($v.PSObject.Properties | Where-Object { $_.Name -notlike 'PS*' } | ForEach-Object { $_.Name })
        $o = @{ exe = $exe; values = $names; debugger = [string]$v.Debugger; globalFlag = [string]$v.GlobalFlag; mitigation = $null; enabled = @() }
        if ($v.MitigationOptions) { $o.mitigation = (($v.MitigationOptions | ForEach-Object { $_.ToString('X2') }) -join '') }
        if ($v.UseFilter) { $o.useFilter = $true }
        try {
            $pm = Get-ProcessMitigation -Name $exe -ErrorAction Stop
            if ($pm) {
                foreach ($grp in 'Dep', 'Aslr', 'StrictHandle', 'SystemCall', 'ExtensionPoint', 'DynamicCode', 'Cfg', 'BinarySignature', 'FontDisable', 'ImageLoad', 'Payload', 'ChildProcess', 'SEHOP', 'Heap', 'UserShadowStack') {
                    $g = $pm.$grp
                    if (-not $g) { continue }
                    foreach ($pp in $g.PSObject.Properties) {
                        if ([string]$pp.Value -eq 'ON') { $o.enabled += ($grp + '.' + $pp.Name) }
                    }
                }
            }
        } catch {}
        $ep.ifeo += $o
    }
    try {
        $sm = Get-ProcessMitigation -System -ErrorAction Stop
        $ep.system = @{ forceRelocate = [string]$sm.Aslr.ForceRelocateImages; bottomUp = [string]$sm.Aslr.BottomUp; dep = [string]$sm.Dep.Enable; cfg = [string]$sm.Cfg.Enable; sehop = [string]$sm.SEHOP.Enable }
    } catch {}
    $result.exploit = $ep
} catch { $result.errors += "exploit: $($_.Exception.Message)" }

# ---------------- real disk speed (random 4 KB read / write-through write latency) ----------------
try {
    $targets = @{}
    $addTarget = {
        param([string]$path, [bool]$canWrite)
        if (-not $path -or $path -notmatch '^([A-Za-z]):') { return }
        $L = $Matches[1].ToUpperInvariant()
        if (-not $diskByLetter.ContainsKey($L) -or $diskByLetter[$L].type -ne 'local') { return }
        if (-not $targets.ContainsKey($L)) { $targets[$L] = @{ letter = $L; readFiles = New-Object System.Collections.ArrayList; writeDirs = New-Object System.Collections.ArrayList } }
        [void]$targets[$L].readFiles.Add($path)
        if ($canWrite) { [void]$targets[$L].writeDirs.Add($path) }
    }
    $sysL = ([string]$env:SystemDrive).Substring(0, 1).ToUpperInvariant()
    & $addTarget $env:TEMP $true
    & $addTarget (Join-Path $env:SystemRoot 'System32') $false
    if ($result.locations) {
        foreach ($pl in @($result.locations.platform)) { if ($pl) { & $addTarget (Join-Path ([string]$pl.real) 'bin') $false } }
        & $addTarget ([string]$result.locations.temp.real) $true
        & $addTarget ([string]$result.locations.localAppData.real) $true
    }
    foreach ($bb in @($result.bases)) {
        if ($bb -and $bb.type -eq 'file' -and $bb.exists -and -not $bb.unc) {
            & $addTarget (Join-Path ([string]$bb.path) '1Cv8.1CD') $false
            & $addTarget ([string]$bb.path) $true
        }
    }
    foreach ($dd in @($result.disks)) { if ($dd -and $dd.type -eq 'local' -and $dd.letter) { & $addTarget ($dd.letter + ':\') $false } }
    $order = @($targets.Keys | Sort-Object { if ($_ -eq $sysL) { 0 } else { 1 } }, { $_ }) | Select-Object -First 6
    $result.diskProbe = Invoke-DiskProbe @($order | ForEach-Object { $targets[$_] })
} catch { $result.errors += "diskProbe: $($_.Exception.Message)" }

# ---------------- Windows performance tuning (v1.4) ----------------
try {
    $tn = @{}
    # SysMain (Superfetch) and Prefetch
    $sm = Get-Service -Name SysMain -ErrorAction SilentlyContinue
    if ($sm) { $tn.sysMain = @{ status = [string]$sm.Status; startType = [string]$sm.StartType } }
    try {
        $pf = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management\PrefetchParameters' -ErrorAction Stop
        if ($null -ne $pf.EnablePrefetcher) { $tn.prefetcher = [int]$pf.EnablePrefetcher }
    } catch {}
    # NTFS last access time updates (bit 31 = system managed, bit 0 = disabled)
    try {
        $fsk = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem' -ErrorAction Stop
        if ($null -ne $fsk.NtfsDisableLastAccessUpdate) {
            $raw = [int64]$fsk.NtfsDisableLastAccessUpdate
            if ($raw -lt 0) { $raw = $raw + 4294967296 }
            $tn.lastAccess = @{ raw = $raw; systemManaged = [bool]($raw -band [int64]2147483648); disabled = [bool]($raw -band 1) }
        }
    } catch {}
    # TCP receive window auto-tuning
    try {
        $ts = Get-NetTCPSetting -SettingName Internet -ErrorAction Stop | Select-Object -First 1
        if ($ts -and $ts.AutoTuningLevelLocal) { $tn.tcpAutoTuning = [string]$ts.AutoTuningLevelLocal }
    } catch {}
    if (-not $tn.tcpAutoTuning) {
        try {
            $ng = (& netsh.exe int tcp show global) -join "`n"
            if ($ng -match '(?im)^.*auto-?tuning[^:]*:\s*(\w+)') { $tn.tcpAutoTuning = $Matches[1] }
        } catch {}
    }
    # power throttling (EcoQoS) switch
    try {
        $pt = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Power\PowerThrottling' -ErrorAction Stop
        if ($null -ne $pt.PowerThrottlingOff) { $tn.powerThrottlingOff = ([int]$pt.PowerThrottlingOff -eq 1) }
    } catch {}
    if ($null -eq $tn.powerThrottlingOff) { $tn.powerThrottlingOff = $false }
    # DNS client service
    try {
        $dc = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\Dnscache' -ErrorAction Stop
        $dsv = Get-Service -Name Dnscache -ErrorAction SilentlyContinue
        $tn.dnsCache = @{ start = [int]$dc.Start; status = $(if ($dsv) { [string]$dsv.Status } else { '' }) }
    } catch {}
    # disk write cache (physical disks that hold local volumes)
    $wc = @()
    try {
        $letters = @{}
        foreach ($dd in @($result.disks)) {
            if ($dd -and $null -ne $dd.diskNumber -and $dd.type -eq 'local') {
                $k = [string]$dd.diskNumber
                if (-not $letters.ContainsKey($k)) { $letters[$k] = @() }
                $letters[$k] += $dd.letter
            }
        }
        foreach ($pd in (Get-PhysicalDisk -ErrorAction SilentlyContinue)) {
            $k = [string]$pd.DeviceId
            if (-not $letters.ContainsKey($k)) { continue }
            try {
                $ap = Get-StorageAdvancedProperty -PhysicalDisk $pd -ErrorAction Stop
                $wc += @{ disk = [int]$pd.DeviceId; model = [string]$pd.FriendlyName; letters = @($letters[$k]); cacheEnabled = $ap.IsDeviceCacheEnabled; powerProtected = $ap.IsPowerProtected }
            } catch {}
        }
    } catch {}
    $tn.writeCache = $wc
    # virtualization based security / memory integrity (HVCI)
    try {
        $dg = Get-CimInstance -Namespace 'root\Microsoft\Windows\DeviceGuard' -ClassName Win32_DeviceGuard -ErrorAction Stop
        if ($dg) { $tn.vbs = @{ status = [int]$dg.VirtualizationBasedSecurityStatus; running = @($dg.SecurityServicesRunning | ForEach-Object { [int]$_ }) } }
    } catch {}
    # Fast Startup (hybrid shutdown): "shut down" does not restart the kernel
    try {
        $hb = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Power' -ErrorAction Stop
        if ($null -ne $hb.HiberbootEnabled) { $tn.fastStartup = ([int]$hb.HiberbootEnabled -eq 1) }
    } catch {}
    try {
        $hf = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Power' -ErrorAction Stop
        if ($null -ne $hf.HibernateEnabled) { $tn.hibernate = ([int]$hf.HibernateEnabled -eq 1) }
    } catch {}
    # network adapters: power saving and Energy Efficient Ethernet
    $nics = @()
    try {
        foreach ($na in @(Get-NetAdapter -Physical -ErrorAction Stop | Where-Object { $_.Status -eq 'Up' })) {
            $o = @{ name = [string]$na.Name; desc = [string]$na.InterfaceDescription; media = [string]$na.NdisPhysicalMedium; mediaType = [string]$na.PhysicalMediaType; virtual = [bool]$na.Virtual; speed = [string]$na.LinkSpeed; allowTurnOff = $null; eee = @() }
            try {
                $pm = Get-NetAdapterPowerManagement -Name $na.Name -ErrorAction Stop
                if ($pm) { $o.allowTurnOff = [string]$pm.AllowComputerToTurnOffDevice }
            } catch {}
            try {
                foreach ($ap in @(Get-NetAdapterAdvancedProperty -Name $na.Name -AllProperties -ErrorAction Stop)) {
                    $kw = [string]$ap.RegistryKeyword
                    if (@('*EEE', 'EnableGreenEthernet', 'AdvancedEEE', 'EEELinkAdvertisement', 'GigaLite', 'PowerSavingMode') -notcontains $kw) { continue }
                    $o.eee += @{ keyword = $kw; value = [string](@($ap.RegistryValue) -join ','); display = [string]$ap.DisplayValue; name = [string]$ap.DisplayName }
                }
            } catch {}
            $nics += $o
        }
    } catch {}
    $tn.nics = $nics
    $result.tuning = $tn
} catch { $result.errors += "tuning: $($_.Exception.Message)" }

$result.durationMs = [math]::Round($sw.Elapsed.TotalMilliseconds)
Write-JsonFile $result $OutFile
