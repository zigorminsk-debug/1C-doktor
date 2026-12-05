# 1C-Doktor: fast discovery of installed 1C:Enterprise 8 platforms, launcher settings and infobase lists.
# NOTE: keep this file ASCII-only (Windows PowerShell 5.1 compatibility).
param(
    [Parameter(Mandatory = $true)][string]$OutFile
)
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'

function Write-JsonFile($obj, [string]$path) {
    $json = $obj | ConvertTo-Json -Depth 10 -Compress
    [IO.File]::WriteAllText($path, $json, (New-Object Text.UTF8Encoding($false)))
}

function Read-TextSafe([string]$path, [int]$maxBytes = 2097152) {
    try {
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
        $fi = Get-Item -LiteralPath $path
        if ($fi.Length -gt $maxBytes) { return $null }
        return [IO.File]::ReadAllText($path)
    } catch { return $null }
}

function Get-FileInfoObj([string]$path, [bool]$withText = $true) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
    $fi = Get-Item -LiteralPath $path
    $o = @{ path = $path; size = [int64]$fi.Length; modified = $fi.LastWriteTime.ToString('o') }
    if ($withText) { $o.text = Read-TextSafe $path }
    return $o
}

function Get-PeArch([string]$Path) {
    try {
        $fs = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
        try {
            $br = New-Object IO.BinaryReader($fs)
            [void]$fs.Seek(0x3C, [IO.SeekOrigin]::Begin)
            $peOff = $br.ReadInt32()
            [void]$fs.Seek($peOff + 4, [IO.SeekOrigin]::Begin)
            $m = $br.ReadUInt16()
            if ($m -eq 0x8664) { return 'x64' }
            if ($m -eq 0x14c) { return 'x86' }
            if ($m -eq 0xAA64) { return 'arm64' }
            return 'unknown'
        } finally { $fs.Close() }
    } catch { return 'unknown' }
}

$result = @{
    schema      = 1
    timestamp   = (Get-Date).ToString('o')
    computer    = $env:COMPUTERNAME
    user        = $env:USERNAME
    isAdmin     = $false
    is64BitOS   = [Environment]::Is64BitOperatingSystem
    paths       = @{
        appData      = $env:APPDATA
        localAppData = $env:LOCALAPPDATA
        programData  = $env:ProgramData
        temp         = $env:TEMP
    }
    installs    = @()
    roots       = @()
    cestart     = @()
    infobaseLists = @()
    logcfg      = @()
    running     = @()
    services    = @()
    licenses    = @{ softwareFiles = @(); hasplmsInstalled = $false; hasplmsRunning = $false }
}

try {
    $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    $result.isAdmin = $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    try { $result.userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value } catch {}
} catch {}

# ---------------- platform roots ----------------
$rootSet = New-Object System.Collections.ArrayList
function Add-Root([string]$r) {
    if (-not $r) { return }
    $r = $r.TrimEnd('\')
    if (-not (Test-Path -LiteralPath $r -PathType Container)) { return }
    foreach ($x in $rootSet) { if ($x -ieq $r) { return } }
    [void]$rootSet.Add($r)
}
Add-Root "$env:ProgramFiles\1cv8"
Add-Root "$env:ProgramW6432\1cv8"
Add-Root "${env:ProgramFiles(x86)}\1cv8"
Add-Root "$env:LOCALAPPDATA\Programs\1cv8"
Add-Root "$env:LOCALAPPDATA\Programs\1cv8_x86"

$uninstallKeys = @(
    'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
)
foreach ($k in (Get-ItemProperty -Path $uninstallKeys -ErrorAction SilentlyContinue)) {
    if (($k.Publisher -match '1C') -and $k.InstallLocation) {
        $loc = ([string]$k.InstallLocation).TrimEnd('\')
        $leaf = Split-Path $loc -Leaf
        if ($leaf -match '^\d+\.\d+\.\d+\.\d+$') { Add-Root (Split-Path $loc -Parent) } else { Add-Root $loc }
    }
}

$installs = @()
$roots = @()
foreach ($root in $rootSet) {
    $rootObj = @{
        path      = $root
        confCfg   = Get-FileInfoObj (Join-Path $root 'conf\conf.cfg')
        cestartExe = $null
    }
    $ce = Join-Path $root 'common\1cestart.exe'
    if (Test-Path -LiteralPath $ce) { $rootObj.cestartExe = $ce }
    $roots += $rootObj

    foreach ($d in (Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue)) {
        if ($d.Name -notmatch '^\d+\.\d+\.\d+\.\d+$') { continue }
        $bin = Join-Path $d.FullName 'bin'
        if (-not (Test-Path -LiteralPath $bin)) { continue }
        $thick = Join-Path $bin '1cv8.exe'
        $thin = Join-Path $bin '1cv8c.exe'
        $hasThick = Test-Path -LiteralPath $thick
        $hasThin = Test-Path -LiteralPath $thin
        if (-not ($hasThick -or $hasThin)) { continue }
        $archExe = $thin
        if (-not $hasThin) { $archExe = $thick }
        $installs += @{
            version   = $d.Name
            root      = $root
            path      = $d.FullName
            bin       = $bin
            arch      = (Get-PeArch $archExe)
            thick     = $(if ($hasThick) { $thick } else { $null })
            thin      = $(if ($hasThin) { $thin } else { $null })
            server    = (Test-Path -LiteralPath (Join-Path $bin 'ragent.exe'))
            confCfg   = Get-FileInfoObj (Join-Path $bin 'conf\conf.cfg')
            nethasp   = Get-FileInfoObj (Join-Path $bin 'conf\nethasp.ini')
            installed = $d.CreationTime.ToString('o')
        }
    }
}
$result.installs = $installs
$result.roots = $roots

# ---------------- technological log configs ----------------
$logcfgCandidates = New-Object System.Collections.ArrayList
foreach ($i in $installs) { [void]$logcfgCandidates.Add((Join-Path $i.bin 'conf\logcfg.xml')) }
foreach ($r in $rootSet) { [void]$logcfgCandidates.Add((Join-Path $r 'conf\logcfg.xml')) }
[void]$logcfgCandidates.Add("$env:ProgramData\1C\1cv8\conf\logcfg.xml")
[void]$logcfgCandidates.Add("$env:ProgramData\1C\1cv8\logcfg.xml")
[void]$logcfgCandidates.Add("$env:APPDATA\1C\1cv8\conf\logcfg.xml")
[void]$logcfgCandidates.Add("$env:APPDATA\1C\1cv8\logcfg.xml")
$seen = @{}
$logcfg = @()
foreach ($c in $logcfgCandidates) {
    $key = $c.ToLowerInvariant()
    if ($seen.ContainsKey($key)) { continue }
    $seen[$key] = $true
    $f = Get-FileInfoObj $c
    if ($f) { $logcfg += $f }
}
$result.logcfg = $logcfg

# ---------------- launcher (1CEStart) settings and infobase lists ----------------
$cestartFiles = @(
    "$env:APPDATA\1C\1CEStart\1cestart.cfg",
    "$env:ProgramData\1C\1CEStart\1cestart.cfg"
)
$cestart = @()
$lists = @()
$listSeen = @{}
function Add-List([string]$path, [string]$kind) {
    if (-not $path) { return }
    $key = $path.ToLowerInvariant()
    if ($listSeen.ContainsKey($key)) { return }
    $listSeen[$key] = $true
    $f = Get-FileInfoObj $path
    if ($f) { $f.kind = $kind; $script:lists += $f }
    else { $script:lists += @{ path = $path; kind = $kind; missing = $true } }
}
Add-List "$env:APPDATA\1C\1CEStart\ibases.v8i" 'user'
foreach ($cf in $cestartFiles) {
    $f = Get-FileInfoObj $cf
    if (-not $f) { continue }
    $cestart += $f
    if ($f.text) {
        foreach ($line in ($f.text -split "`r?`n")) {
            if ($line -match '^\s*CommonInfoBases\s*=\s*(.+?)\s*$') { Add-List $Matches[1] 'common' }
        }
    }
}
$result.cestart = $cestart
$result.infobaseLists = $lists

# ---------------- running 1C processes ----------------
$running = @()
foreach ($pr in (Get-Process -Name '1cv8', '1cv8c', '1cv8s', '1cestart' -ErrorAction SilentlyContinue)) {
    $running += @{ pid = $pr.Id; name = $pr.ProcessName; path = $pr.Path; title = $pr.MainWindowTitle }
}
$result.running = $running

# ---------------- licensing ----------------
$lic = @()
foreach ($dir in @("$env:ProgramData\1C\licenses", "$env:APPDATA\1C\licenses", "$env:ProgramData\1C\1cv8\conf")) {
    foreach ($f in (Get-ChildItem -LiteralPath $dir -Filter '*.lic' -File -ErrorAction SilentlyContinue)) { $lic += $f.FullName }
}
$result.licenses.softwareFiles = $lic
$svc = Get-Service -Name 'hasplms' -ErrorAction SilentlyContinue
if ($svc) {
    $result.licenses.hasplmsInstalled = $true
    $result.licenses.hasplmsRunning = ([string]$svc.Status -eq 'Running')
}
$services = @()
foreach ($s in (Get-Service -ErrorAction SilentlyContinue | Where-Object { $_.Name -like '1C:Enterprise*' -or $_.DisplayName -like '1C:Enterprise*' -or $_.Name -like 'ragent*' })) {
    $services += @{ name = $s.Name; display = $s.DisplayName; status = [string]$s.Status }
}
$result.services = $services

Write-JsonFile $result $OutFile
