# 1C-Doktor: applies optimization actions. Input: JSON file { items: [ { id, action, params } ] }.
# NOTE: keep this file ASCII-only (Windows PowerShell 5.1 compatibility).
param(
    [Parameter(Mandatory = $true)][string]$InputFile,
    [Parameter(Mandatory = $true)][string]$OutFile
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Write-JsonFile($obj, [string]$path) {
    $json = ConvertTo-Json -InputObject $obj -Depth 8 -Compress
    [IO.File]::WriteAllText($path, $json, (New-Object Text.UTF8Encoding($false)))
}

function Test-1CRunning {
    return [bool](Get-Process -Name '1cv8', '1cv8c', '1cv8s' -ErrorAction SilentlyContinue)
}

function Stamp { return (Get-Date).ToString('yyyyMMdd-HHmmss') }

function Remove-Tree([string]$path) {
    $freed = [int64]0
    $failed = 0
    if (-not (Test-Path -LiteralPath $path)) { return @{ freed = 0; failed = 0 } }
    foreach ($f in (Get-ChildItem -LiteralPath $path -Recurse -Force -File -ErrorAction SilentlyContinue)) {
        $len = $f.Length
        try { Remove-Item -LiteralPath $f.FullName -Force -ErrorAction Stop; $freed += $len } catch { $failed++ }
    }
    try { Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Stop } catch { $failed++ }
    return @{ freed = $freed; failed = $failed }
}

# Temporary technological log for one measurement. The file is created in the platform
# conf directory (may require elevation); the measuring user gets FullControl on this single
# file so it can be removed later without a second elevation prompt.
function Action-TechLogOn($p) {
    $file = [string]$p.file
    if (-not $file) { throw 'file is required' }
    if ((Test-Path -LiteralPath $file) -and -not $p.force) { throw 'logcfg.xml already exists (TECHLOG_EXISTS)' }
    $loc = [string]$p.location
    if (-not $loc) { throw 'location is required' }
    $dir = Split-Path $file -Parent
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $dur = 2000
    if ($p.minDuration) { $dur = [int]$p.minDuration }
    $esc = [Security.SecurityElement]::Escape($loc)
    $xml = @(
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!-- 1C-Doktor temporary technological log: removed automatically after the measurement -->',
        '<config xmlns="http://v8.1c.ru/v8/tech-log">',
        ('  <log location="' + $esc + '" history="2">'),
        '    <event><eq property="name" value="EXCP"/></event>',
        '    <event><eq property="name" value="LIC"/></event>',
        '    <event><eq property="name" value="CONN"/></event>',
        '    <event><eq property="name" value="SESN"/></event>',
        '    <event><eq property="name" value="ATTN"/></event>',
        '    <event><eq property="name" value="QERR"/></event>',
        '    <event><eq property="name" value="VRSREQUEST"/></event>',
        '    <event><eq property="name" value="VRSRESPONSE"/></event>',
        ('    <event><eq property="name" value="SCALL"/><ge property="duration" value="' + [int]($dur / 4) + '"/></event>'),
        ('    <event><eq property="name" value="CALL"/><ge property="duration" value="' + $dur + '"/></event>'),
        ('    <event><eq property="name" value="DBV8DBENG"/><ge property="duration" value="' + $dur + '"/></event>'),
        ('    <event><eq property="name" value="SDBL"/><ge property="duration" value="' + $dur + '"/></event>'),
        '    <property name="all"/>',
        '  </log>',
        '</config>'
    ) -join "`r`n"
    [IO.File]::WriteAllText($file, $xml, (New-Object Text.UTF8Encoding($true)))
    $granted = $false
    if ($p.userSid) {
        try {
            $acl = Get-Acl -LiteralPath $file
            $sid = New-Object Security.Principal.SecurityIdentifier([string]$p.userSid)
            $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'Allow')
            $acl.AddAccessRule($rule)
            Set-Acl -LiteralPath $file -AclObject $acl
            $granted = $true
        } catch {}
    }
    return @{ message = "techlog on: $file"; file = $file; granted = $granted }
}

function Action-NotIndexed($p) {
    $done = 0; $errors = 0; $dirs = @()
    foreach ($path in @($p.paths)) {
        $path = [string]$path
        if (-not $path -or -not (Test-Path -LiteralPath $path -PathType Container)) { continue }
        $items = @(Get-Item -LiteralPath $path -Force)
        $items += @(Get-ChildItem -LiteralPath $path -Recurse -Force -ErrorAction SilentlyContinue | Select-Object -First 200000)
        foreach ($it in $items) {
            try {
                if (-not ($it.Attributes -band [IO.FileAttributes]::NotContentIndexed)) {
                    $it.Attributes = $it.Attributes -bor [IO.FileAttributes]::NotContentIndexed
                }
                $done++
            } catch { $errors++ }
        }
        $dirs += $path
    }
    if (-not $dirs.Count) { throw 'no folders found' }
    return @{ message = "not indexed: $($dirs -join '; ') (items: $done, errors: $errors)"; items = $done; errors = $errors }
}

function Action-TechLogOff($p) {
    $file = [string]$p.file
    if (-not (Test-Path -LiteralPath $file)) { return @{ message = 'already removed'; removed = $false } }
    $text = [IO.File]::ReadAllText($file)
    if ($text -notmatch '1C-Doktor temporary technological log') { throw 'logcfg.xml was not created by 1C-Doktor' }
    Remove-Item -LiteralPath $file -Force
    if ($p.location -and (Test-Path -LiteralPath ([string]$p.location)) -and $p.removeLogs) { Remove-Item -LiteralPath ([string]$p.location) -Recurse -Force -ErrorAction SilentlyContinue }
    return @{ message = "techlog off: $file"; removed = $true }
}

function Action-ClearCache($p) {
    if (Test-1CRunning) { throw 'Close all 1C:Enterprise windows before clearing the cache (1C_RUNNING)' }
    $guidRe = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    $ids = @()
    if ($p.ids) { $ids = @($p.ids | ForEach-Object { ([string]$_).ToLowerInvariant() }) }
    $freed = [int64]0; $removed = 0; $failed = 0
    foreach ($root in @("$env:APPDATA\1C\1cv8", "$env:LOCALAPPDATA\1C\1cv8")) {
        foreach ($d in (Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue)) {
            if ($d.Name -notmatch $guidRe) { continue }
            if ($ids.Count -gt 0 -and ($ids -notcontains $d.Name.ToLowerInvariant())) { continue }
            $r = Remove-Tree $d.FullName
            $freed += $r.freed; $failed += $r.failed; $removed++
        }
    }
    return @{ message = "removed=$removed freed=$freed failed=$failed"; freed = $freed; removed = $removed; failed = $failed }
}

function Action-CleanTemp($p) {
    $hours = 24
    if ($p.olderThanHours) { $hours = [int]$p.olderThanHours }
    $limit = (Get-Date).AddHours(-$hours)
    $freed = [int64]0; $removed = 0; $failed = 0
    foreach ($f in (Get-ChildItem -LiteralPath $env:TEMP -Recurse -Force -File -ErrorAction SilentlyContinue)) {
        if ($f.LastWriteTime -gt $limit) { continue }
        $len = $f.Length
        try { Remove-Item -LiteralPath $f.FullName -Force -ErrorAction Stop; $freed += $len; $removed++ } catch { $failed++ }
    }
    # remove empty folders
    foreach ($d in (Get-ChildItem -LiteralPath $env:TEMP -Recurse -Force -Directory -ErrorAction SilentlyContinue | Sort-Object { $_.FullName.Length } -Descending)) {
        try { if (-not (Get-ChildItem -LiteralPath $d.FullName -Force -ErrorAction Stop)) { Remove-Item -LiteralPath $d.FullName -Force -ErrorAction Stop } } catch {}
    }
    return @{ message = "removed=$removed freed=$freed failed=$failed"; freed = $freed; removed = $removed; failed = $failed }
}

function Get-ActivePlan {
    $out = (& powercfg.exe /getactivescheme) -join ' '
    if ($out -match '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})') { return $Matches[1].ToLowerInvariant() }
    return $null
}

function Action-PowerHigh($p) {
    $high = '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c'
    $prev = Get-ActivePlan
    $undo = @()
    if ($prev -and $prev -ne $high) { $undo += @{ kind = 'powerplan'; guid = $prev } }
    & powercfg.exe /setactive $high 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { return @{ message = "active=$high"; undo = $undo } }
    # plan hidden (Modern Standby systems) - duplicate it
    $out = (& powercfg.exe /duplicatescheme $high) -join ' '
    if ($out -match '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})') {
        $g = $Matches[1]
        & powercfg.exe /setactive $g | Out-Null
        if ($LASTEXITCODE -eq 0) { return @{ message = "active=$g"; undo = $undo } }
    }
    # last resort: set the "best performance" overlay of the balanced plan
    try {
        & powercfg.exe /overlaysetactive 'ded574b5-45a0-4f42-8737-46345c09c238' 2>$null | Out-Null
        if ($LASTEXITCODE -eq 0) { return @{ message = 'overlay=best-performance' } }
    } catch {}
    throw 'Unable to activate High performance power plan'
}

function Action-DefenderExclusions($p) {
    $paths = @($p.paths | Where-Object { $_ })
    $procs = @($p.processes | Where-Object { $_ })
    $hadP = @(); $hadX = @()
    try { $mp = Get-MpPreference -ErrorAction Stop; $hadP = @($mp.ExclusionPath | Where-Object { $_ } | ForEach-Object { ([string]$_).TrimEnd('\').ToLowerInvariant() }); $hadX = @($mp.ExclusionProcess | Where-Object { $_ } | ForEach-Object { ([string]$_).ToLowerInvariant() }) } catch {}
    $newP = @($paths | Where-Object { $hadP -notcontains ([string]$_).TrimEnd('\').ToLowerInvariant() })
    $newX = @($procs | Where-Object { $hadX -notcontains ([string]$_).ToLowerInvariant() })
    if ($paths.Count -gt 0) { Add-MpPreference -ExclusionPath $paths }
    if ($procs.Count -gt 0) { Add-MpPreference -ExclusionProcess $procs }
    $undo = @()
    if ($newP.Count -or $newX.Count) { $undo += @{ kind = 'defender'; paths = $newP; processes = $newX } }
    return @{ message = "paths=$($paths.Count) processes=$($procs.Count)"; undo = $undo }
}

# MS SQL Server settings: only a fixed whitelist of operations (sp_configure / ALTER DATABASE SET option)
function Action-MssqlConfig($p) {
    $inst = [string]$p.instance
    if ($inst -notmatch '^[\w\.\\\-]+$') { throw "Bad instance name" }
    $sql = $null
    if ([string]$p.op -eq 'sp_configure') {
        $allowed = @('max server memory (MB)', 'max degree of parallelism', 'cost threshold for parallelism', 'optimize for ad hoc workloads')
        $name = [string]$p.name
        if ($allowed -notcontains $name) { throw "Option not allowed: $name" }
        $val = [int64]$p.value
        $sql = "EXEC sp_configure 'show advanced options', 1; RECONFIGURE; EXEC sp_configure '$name', $val; RECONFIGURE;"
    } elseif ([string]$p.op -eq 'db_option') {
        $opt = [string]$p.option
        if (@('AUTO_SHRINK', 'AUTO_CLOSE') -notcontains $opt) { throw "Option not allowed: $opt" }
        if ([string]$p.value -ne 'OFF') { throw "Value not allowed" }
        $db = ([string]$p.db).Replace(']', ']]')
        $sql = "ALTER DATABASE [$db] SET $opt OFF;"
    } else { throw "Unknown op" }
    $cn = New-Object System.Data.SqlClient.SqlConnection("Server=$inst;Integrated Security=SSPI;Connect Timeout=8;Application Name=1C-Doktor")
    try {
        $cn.Open()
        $cmd = $cn.CreateCommand(); $cmd.CommandText = $sql; $cmd.CommandTimeout = 60
        [void]$cmd.ExecuteNonQuery()
    } finally { $cn.Close() }
    return @{ message = "$($p.op) ok" }
}

function Action-DisableTechLog($p) {
    $done = @()
    foreach ($f in @($p.files)) {
        $f = [string]$f
        if (-not (Test-Path -LiteralPath $f)) { continue }
        $dst = "$f.disabled-$(Stamp)"
        Move-Item -LiteralPath $f -Destination $dst -Force
        $done += $dst
    }
    return @{ message = "disabled=$($done.Count)"; backups = $done }
}

function Set-CfgValue([string]$file, [string]$key, [string]$value) {
    $dir = Split-Path $file -Parent
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $lines = @()
    $bom = $true
    $backup = $null
    if (Test-Path -LiteralPath $file) {
        $bytes = [IO.File]::ReadAllBytes($file)
        $bom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
        $backup = "$file.bak-$(Stamp)"
        Copy-Item -LiteralPath $file -Destination $backup -Force
        $lines = @([IO.File]::ReadAllText($file) -split "`r?`n")
    }
    $found = $false
    $out = New-Object System.Collections.ArrayList
    foreach ($l in $lines) {
        if ($l -match ('^\s*' + [regex]::Escape($key) + '\s*=')) {
            if (-not $found) { [void]$out.Add("$key=$value"); $found = $true }
        } else { [void]$out.Add($l) }
    }
    while ($out.Count -gt 0 -and [string]::IsNullOrWhiteSpace([string]$out[$out.Count - 1])) { $out.RemoveAt($out.Count - 1) }
    if (-not $found) { [void]$out.Add("$key=$value") }
    $text = ($out -join "`r`n") + "`r`n"
    [IO.File]::WriteAllText($file, $text, (New-Object Text.UTF8Encoding($bom)))
    return $backup
}

function Action-SetConf($p) {
    $backups = @()
    foreach ($f in @($p.files)) {
        $b = Set-CfgValue ([string]$f) ([string]$p.key) ([string]$p.value)
        if ($b) { $backups += $b }
    }
    return @{ message = "files=$(@($p.files).Count)"; backups = $backups }
}


# ---------------- Windows performance tuning (v1.4+) ----------------
# Every action returns "undo": a list of steps for Action-Restore that bring the previous state back.
# Registry locations are addressed by fixed ids only (no free-form paths from the input).
$RegIds = @{
    prefetcher      = @{ key = 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management\PrefetchParameters'; name = 'EnablePrefetcher' }
    powerThrottling = @{ key = 'HKLM:\SYSTEM\CurrentControlSet\Control\Power\PowerThrottling'; name = 'PowerThrottlingOff' }
    hiberboot       = @{ key = 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Power'; name = 'HiberbootEnabled' }
    dnscache        = @{ key = 'HKLM:\SYSTEM\CurrentControlSet\Services\Dnscache'; name = 'Start' }
}
$NicKeywords = @('*EEE', 'EnableGreenEthernet', 'AdvancedEEE', 'EEELinkAdvertisement', 'GigaLite', 'PowerSavingMode')

function Set-RegDword([string]$key, [string]$name, [int]$value) {
    if (-not (Test-Path -LiteralPath $key)) { New-Item -Path $key -Force | Out-Null }
    New-ItemProperty -LiteralPath $key -Name $name -PropertyType DWord -Value $value -Force | Out-Null
}

function Get-RegId([string]$id) {
    $r = $RegIds[$id]
    if (-not $r) { throw "Unknown registry id: $id" }
    $v = $null
    try { $v = (Get-ItemProperty -LiteralPath $r.key -ErrorAction Stop).($r.name) } catch {}
    if ($null -ne $v) { $v = [int]$v }
    return $v
}

function Set-RegId([string]$id, $value) {
    $r = $RegIds[$id]
    if (-not $r) { throw "Unknown registry id: $id" }
    if ($null -eq $value) { Remove-ItemProperty -LiteralPath $r.key -Name $r.name -ErrorAction SilentlyContinue }
    else { Set-RegDword $r.key $r.name ([int]$value) }
}

function Get-TcpAutoTuning {
    try { $ts = Get-NetTCPSetting -SettingName Internet -ErrorAction Stop | Select-Object -First 1; if ($ts.AutoTuningLevelLocal) { return ([string]$ts.AutoTuningLevelLocal).ToLowerInvariant() } } catch {}
    return $null
}

function Get-LastAccessValue {
    # fsutil "disablelastaccess" values: 0 user managed enabled, 1 user managed disabled, 2 system managed enabled, 3 system managed disabled
    try {
        $raw = [int64](Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem' -ErrorAction Stop).NtfsDisableLastAccessUpdate
        if ($raw -lt 0) { $raw = $raw + 4294967296 }
        return [int](($raw -band 1) + $(if ($raw -band [int64]2147483648) { 2 } else { 0 }))
    } catch { return $null }
}

function Action-SysMainOn($p) {
    $msg = @()
    $undo = @()
    $svc = Get-Service -Name SysMain -ErrorAction Stop
    $undo += @{ kind = 'service'; name = 'SysMain'; startType = [string]$svc.StartType; running = ([string]$svc.Status -eq 'Running') }
    Set-Service -Name SysMain -StartupType Automatic -ErrorAction Stop
    try { Start-Service -Name SysMain -ErrorAction Stop; $msg += 'SysMain=Running' } catch { $msg += 'SysMain=Automatic (start after reboot)' }
    $cur = Get-RegId 'prefetcher'
    if ($null -ne $cur -and $cur -ne 3) { $undo += @{ kind = 'reg'; id = 'prefetcher'; value = $cur }; Set-RegId 'prefetcher' 3; $msg += 'EnablePrefetcher=3' }
    return @{ message = ($msg -join ' '); undo = $undo }
}

function Action-TcpAutoTuning($p) {
    $prev = Get-TcpAutoTuning
    $out = (& netsh.exe int tcp set global autotuninglevel=normal) -join ' '
    if ($LASTEXITCODE -ne 0) { throw "netsh failed: $out" }
    $undo = @()
    if ($prev -and $prev -ne 'normal') { $undo += @{ kind = 'tcp'; level = $prev } }
    return @{ message = 'autotuninglevel=normal'; undo = $undo }
}

function Action-NtfsLastAccess($p) {
    $prev = Get-LastAccessValue
    $out = (& fsutil.exe behavior set disablelastaccess 1) -join ' '
    if ($LASTEXITCODE -ne 0) { throw "fsutil failed: $out" }
    $undo = @()
    if ($null -ne $prev -and $prev -ne 1) { $undo += @{ kind = 'lastaccess'; value = $prev } }
    return @{ message = 'disablelastaccess=1 (after reboot)'; reboot = $true; undo = $undo }
}

function Action-PowerThrottlingOff($p) {
    $prev = Get-RegId 'powerThrottling'
    Set-RegId 'powerThrottling' 1
    return @{ message = 'PowerThrottlingOff=1 (after reboot)'; reboot = $true; undo = @(@{ kind = 'reg'; id = 'powerThrottling'; value = $prev }) }
}

function Action-DnsCacheOn($p) {
    $prev = Get-RegId 'dnscache'
    Set-RegId 'dnscache' 2
    $started = $false
    try { Start-Service -Name Dnscache -ErrorAction Stop; $started = $true } catch {}
    return @{ message = $(if ($started) { 'Dnscache=Running' } else { 'Dnscache=Automatic (after reboot)' }); reboot = (-not $started); undo = @(@{ kind = 'reg'; id = 'dnscache'; value = $prev }) }
}

function Action-FastStartupOff($p) {
    $prev = Get-RegId 'hiberboot'
    Set-RegId 'hiberboot' 0
    return @{ message = 'HiberbootEnabled=0'; undo = @(@{ kind = 'reg'; id = 'hiberboot'; value = $prev }) }
}

function Set-NicTurnOff([string]$name, [string]$state) {
    # state: Enabled | Disabled. Set-NetAdapterPowerManagement first, PnPCapabilities as a fallback.
    try { Set-NetAdapterPowerManagement -Name $name -AllowComputerToTurnOffDevice $state -ErrorAction Stop; return 'cmdlet' } catch {}
    $na = Get-NetAdapter -Name $name -ErrorAction Stop
    $guid = ([string]$na.InterfaceGuid).ToLowerInvariant()
    $cls = 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e972-e325-11ce-bfc1-08002be10318}'
    foreach ($k in (Get-ChildItem -LiteralPath $cls -ErrorAction Stop)) {
        $v = Get-ItemProperty -LiteralPath $k.PSPath -ErrorAction SilentlyContinue
        if ($v -and ([string]$v.NetCfgInstanceId).ToLowerInvariant() -eq $guid) {
            if ($state -eq 'Disabled') { Set-RegDword ($k.PSPath) 'PnPCapabilities' 24 }
            else { Remove-ItemProperty -LiteralPath $k.PSPath -Name 'PnPCapabilities' -ErrorAction SilentlyContinue }
            return 'registry'
        }
    }
    throw "Adapter registry key not found: $name"
}

function Action-NicPower($p) {
    $msg = @()
    $undo = @()
    $reboot = $false
    foreach ($name in @($p.adapters | Where-Object { $_ })) {
        $na = Get-NetAdapter -Name ([string]$name) -Physical -ErrorAction Stop
        $pm = $null
        try { $pm = Get-NetAdapterPowerManagement -Name $na.Name -ErrorAction Stop } catch {}
        if ($pm -and [string]$pm.AllowComputerToTurnOffDevice -eq 'Enabled') {
            $how = Set-NicTurnOff $na.Name 'Disabled'
            if ($how -eq 'registry') { $reboot = $true }
            $undo += @{ kind = 'nic_turnoff'; adapter = [string]$na.Name; state = 'Enabled' }
            $msg += "$($na.Name): turn-off=Disabled ($how)"
        }
        foreach ($ap in @(Get-NetAdapterAdvancedProperty -Name $na.Name -AllProperties -ErrorAction SilentlyContinue)) {
            $kw = [string]$ap.RegistryKeyword
            if ($NicKeywords -notcontains $kw) { continue }
            $prev = [string](@($ap.RegistryValue) -join ',')
            if ($prev -eq '0' -or $prev -notmatch '^\d+$') { continue }
            Set-NetAdapterAdvancedProperty -Name $na.Name -RegistryKeyword $kw -RegistryValue '0' -NoRestart -ErrorAction Stop
            $undo += @{ kind = 'nic_prop'; adapter = [string]$na.Name; keyword = $kw; value = $prev }
            $msg += "$($na.Name): $kw=0"
            $script:nicRestart = $true
        }
        if ($script:nicRestart) { Restart-NetAdapter -Name $na.Name -Confirm:$false -ErrorAction SilentlyContinue; $script:nicRestart = $false }
    }
    if (-not $msg.Count) { $msg += 'nothing to change' }
    return @{ message = ($msg -join '; '); reboot = $reboot; undo = $undo }
}

# Restore the state saved by a previous action ("undo" steps). Only whitelisted kinds and values.
function Action-Restore($p) {
    $done = @()
    $reboot = $false
    $steps = @($p.steps)
    [array]::Reverse($steps)
    foreach ($st in $steps) {
        switch ([string]$st.kind) {
            'reg' {
                $v = $null
                if ($null -ne $st.value) { $v = [int]$st.value }
                Set-RegId ([string]$st.id) $v
                $done += "reg:$($st.id)=$v"
                if (@('powerThrottling', 'dnscache') -contains [string]$st.id) { $reboot = $true }
            }
            'service' {
                if (@('SysMain', 'Dnscache') -notcontains [string]$st.name) { throw "Service not allowed: $($st.name)" }
                $t = [string]$st.startType
                if (@('Automatic', 'Manual', 'Disabled') -notcontains $t) { $t = 'Manual' }
                if (-not $st.running) { Stop-Service -Name $st.name -Force -ErrorAction SilentlyContinue }
                Set-Service -Name $st.name -StartupType $t -ErrorAction Stop
                $done += "service:$($st.name)=$t"
            }
            'tcp' {
                $lvl = ([string]$st.level).ToLowerInvariant()
                if (@('normal', 'disabled', 'highlyrestricted', 'restricted', 'experimental') -notcontains $lvl) { throw "Bad level: $lvl" }
                $out = (& netsh.exe int tcp set global "autotuninglevel=$lvl") -join ' '
                if ($LASTEXITCODE -ne 0) { throw "netsh failed: $out" }
                $done += "tcp=$lvl"
            }
            'lastaccess' {
                $v = [int]$st.value
                if ($v -lt 0 -or $v -gt 3) { throw "Bad value: $v" }
                $out = (& fsutil.exe behavior set disablelastaccess $v) -join ' '
                if ($LASTEXITCODE -ne 0) { throw "fsutil failed: $out" }
                $reboot = $true
                $done += "lastaccess=$v"
            }
            'nic_turnoff' {
                $state = $(if ([string]$st.state -eq 'Disabled') { 'Disabled' } else { 'Enabled' })
                $how = Set-NicTurnOff ([string]$st.adapter) $state
                if ($how -eq 'registry') { $reboot = $true }
                $done += "nic:$($st.adapter) turn-off=$state"
            }
            'nic_prop' {
                if ($NicKeywords -notcontains [string]$st.keyword) { throw "Keyword not allowed: $($st.keyword)" }
                if ([string]$st.value -notmatch '^\d+$') { throw "Bad value: $($st.value)" }
                Set-NetAdapterAdvancedProperty -Name ([string]$st.adapter) -RegistryKeyword ([string]$st.keyword) -RegistryValue ([string]$st.value) -ErrorAction Stop
                $done += "nic:$($st.adapter) $($st.keyword)=$($st.value)"
            }
            'powerplan' {
                $g = [string]$st.guid
                if ($g -notmatch '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') { throw "Bad plan: $g" }
                & powercfg.exe /setactive $g | Out-Null
                if ($LASTEXITCODE -ne 0) { throw "powercfg failed for $g" }
                $done += "powerplan=$g"
            }
            'defender' {
                $paths = @($st.paths | Where-Object { $_ })
                $procs = @($st.processes | Where-Object { $_ })
                if ($paths.Count -gt 0) { Remove-MpPreference -ExclusionPath $paths -ErrorAction Stop }
                if ($procs.Count -gt 0) { Remove-MpPreference -ExclusionProcess $procs -ErrorAction Stop }
                $done += "defender: paths=$($paths.Count) processes=$($procs.Count)"
            }
            default { throw "Unknown restore kind: $($st.kind)" }
        }
    }
    return @{ message = ($done -join '; '); reboot = $reboot }
}

$inp = [IO.File]::ReadAllText($InputFile) | ConvertFrom-Json
$results = New-Object System.Collections.ArrayList
foreach ($item in @($inp.items)) {
    $r = @{ id = [string]$item.id; action = [string]$item.action; ok = $false }
    try {
        $res = $null
        switch ([string]$item.action) {
            'clear_cache'         { $res = Action-ClearCache $item.params }
            'clean_temp'          { $res = Action-CleanTemp $item.params }
            'power_high'          { $res = Action-PowerHigh $item.params }
            'defender_exclusions' { $res = Action-DefenderExclusions $item.params }
            'disable_techlog'     { $res = Action-DisableTechLog $item.params }
            'set_conf'            { $res = Action-SetConf $item.params }
            'techlog_on'          { $res = Action-TechLogOn $item.params }
            'techlog_off'         { $res = Action-TechLogOff $item.params }
            'not_indexed'         { $res = Action-NotIndexed $item.params }
            'mssql_config'        { $res = Action-MssqlConfig $item.params }
            'sysmain_on'          { $res = Action-SysMainOn $item.params }
            'tcp_autotuning'      { $res = Action-TcpAutoTuning $item.params }
            'ntfs_lastaccess'     { $res = Action-NtfsLastAccess $item.params }
            'power_throttling_off' { $res = Action-PowerThrottlingOff $item.params }
            'dnscache_on'         { $res = Action-DnsCacheOn $item.params }
            'fast_startup_off'    { $res = Action-FastStartupOff $item.params }
            'nic_power'           { $res = Action-NicPower $item.params }
            'restore'             { $res = Action-Restore $item.params }
            default               { throw "Unknown action: $($item.action)" }
        }
        $r.ok = $true
        $r.result = $res
    } catch {
        $r.error = $_.Exception.Message
    }
    [void]$results.Add($r)
}
Write-JsonFile @($results) $OutFile
