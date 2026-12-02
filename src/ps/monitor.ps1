# 1C-Doktor: live resource monitor. Prints one JSON line per sample to stdout.
# NOTE: keep this file ASCII-only (Windows PowerShell 5.1 compatibility).
param(
    [int]$IntervalMs = 1000,
    [int]$MaxSeconds = 1800
)
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false) } catch {}

function To-AsciiJson($obj) {
    $json = $obj | ConvertTo-Json -Depth 6 -Compress
    # escape every non-ASCII char so the stream is encoding-independent
    return [regex]::Replace($json, '[^\x00-\x7F]', { param($m) '\u{0:x4}' -f [int][char]$m.Value })
}

$logical = [Environment]::ProcessorCount
$oneC = @('1cv8', '1cv8c', '1cv8s', '1cestart')
$prev = @{}
$prevTime = Get-Date
$start = Get-Date
$seq = 0

# warm up WMI perf providers (first formatted sample is often meaningless)
[void](Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'")
[void](Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk -Filter "Name='_Total'")
foreach ($p in (Get-Process)) { try { $prev[$p.Id] = @{ cpu = $p.TotalProcessorTime.TotalSeconds; name = $p.ProcessName } } catch {} }
Start-Sleep -Milliseconds 300

while ($true) {
    $tickStart = Get-Date
    $seq++
    $s = @{ seq = $seq; t = [DateTimeOffset]::Now.ToUnixTimeMilliseconds() }
    try {
        $cpu = Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'"
        $s.cpu = [int]$cpu.PercentProcessorTime
    } catch {}
    try {
        $os = Get-CimInstance Win32_OperatingSystem
        $s.freeMemMB = [math]::Round($os.FreePhysicalMemory / 1024)
        $s.totalMemMB = [math]::Round($os.TotalVisibleMemorySize / 1024)
    } catch {}
    try {
        $dk = Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk -Filter "Name='_Total'"
        $s.diskBusy = [math]::Min(100, [int]$dk.PercentDiskTime)
        $s.diskRead = [int64]$dk.DiskReadBytesPersec
        $s.diskWrite = [int64]$dk.DiskWriteBytesPersec
        $s.diskQueue = [int]$dk.CurrentDiskQueueLength
    } catch {}
    try {
        $rx = [int64]0; $tx = [int64]0
        foreach ($n in (Get-CimInstance Win32_PerfFormattedData_Tcpip_NetworkInterface)) { $rx += [int64]$n.BytesReceivedPersec; $tx += [int64]$n.BytesSentPersec }
        $s.netRx = $rx; $s.netTx = $tx
    } catch {}

    $now = Get-Date
    $elapsed = ($now - $prevTime).TotalSeconds
    if ($elapsed -le 0) { $elapsed = 1 }
    $cur = @{}
    $deltas = @()
    $procs1c = @()
    foreach ($p in (Get-Process)) {
        $c = 0.0
        try { $c = $p.TotalProcessorTime.TotalSeconds } catch {}
        $cur[$p.Id] = @{ cpu = $c; name = $p.ProcessName }
        $d = 0.0
        if ($prev.ContainsKey($p.Id)) { $d = $c - $prev[$p.Id].cpu } else { $d = 0.0 }
        if ($d -lt 0) { $d = 0 }
        $pct = [math]::Round($d / $elapsed / $logical * 100, 1)
        if ($p.Id -ne 0 -and $pct -gt 0.4) { $deltas += @{ name = $p.ProcessName; pid = $p.Id; cpu = $pct } }
        if ($oneC -contains $p.ProcessName.ToLowerInvariant()) {
            $o = @{
                pid     = $p.Id
                name    = $p.ProcessName
                cpu     = $pct
                cpuCore = [math]::Round($d / $elapsed * 100, 1)
                ws      = [int64]$p.WorkingSet64
                priv    = [int64]$p.PrivateMemorySize64
                hwnd    = [int64]$p.MainWindowHandle
                title   = [string]$p.MainWindowTitle
                resp    = [bool]$p.Responding
                threads = $p.Threads.Count
                handles = $p.HandleCount
            }
            try { $o.started = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() } catch {}
            try { $o.path = $p.Path } catch {}
            $procs1c += $o
        }
    }
    if ($procs1c.Count -gt 0) {
        try {
            $wmi = @{}
            foreach ($w in (Get-CimInstance Win32_Process -Filter "Name LIKE '1cv8%' OR Name='1cestart.exe'")) { $wmi[[int]$w.ProcessId] = $w }
            foreach ($o in $procs1c) {
                $w = $wmi[[int]$o.pid]
                if ($w) {
                    $o.ioRead = [int64]$w.ReadTransferCount
                    $o.ioWrite = [int64]$w.WriteTransferCount
                    $o.ioOther = [int64]$w.OtherTransferCount
                    $o.parent = [int]$w.ParentProcessId
                    $o.pageFaults = [int64]$w.PageFaults
                }
            }
        } catch {}
    }
    $s.top = @($deltas | Sort-Object { $_.cpu } -Descending | Select-Object -First 6)
    $s.procs = $procs1c
    $prev = $cur
    $prevTime = $now

    [Console]::Out.WriteLine((To-AsciiJson $s))
    [Console]::Out.Flush()

    if (((Get-Date) - $start).TotalSeconds -gt $MaxSeconds) { break }
    $spent = ((Get-Date) - $tickStart).TotalMilliseconds
    $sleep = [int]($IntervalMs - $spent)
    if ($sleep -gt 50) { Start-Sleep -Milliseconds $sleep }
}
