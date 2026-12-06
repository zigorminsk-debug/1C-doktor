# 1C-Doktor: live resource monitor. Prints one JSON line per sample to stdout.
# NOTE: keep this file ASCII-only (Windows PowerShell 5.1 compatibility).
#
# Design: process sampling (Get-Process) is cheap and runs in the main loop, so the first
# sample is emitted immediately. WMI performance classes (Win32_PerfFormattedData_*) can take
# 10-60 seconds on the first call on real PCs (WMI ADAP refresh, AV hooks), so they are polled
# in a separate runspace and the main loop always uses the latest available snapshot.
param(
    [int]$IntervalMs = 1000,
    [int]$MaxSeconds = 1800
)
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false) } catch {}

function To-AsciiJson($obj) {
    $json = $obj | ConvertTo-Json -Depth 6 -Compress
    $sb = New-Object Text.StringBuilder
    foreach ($ch in $json.ToCharArray()) {
        $code = [int]$ch
        if ($code -lt 128) { [void]$sb.Append($ch) } else { [void]$sb.Append(('\u{0:x4}' -f $code)) }
    }
    return $sb.ToString()
}

function Emit($obj) {
    [Console]::Out.WriteLine((To-AsciiJson $obj))
    [Console]::Out.Flush()
}

Emit @{ hello = 1; ps = $PSVersionTable.PSVersion.ToString(); pid = $PID; lang = $ExecutionContext.SessionState.LanguageMode.ToString() }

# ---------------- background WMI perf poller ----------------
$perf = [hashtable]::Synchronized(@{ ready = $false; error = $null; stop = $false })
$perfScript = {
    param($perf, $intervalMs)
    $ErrorActionPreference = 'SilentlyContinue'
    $opt = @{ OperationTimeoutSec = 15 }
    while (-not $perf.stop) {
        $t0 = Get-Date
        try {
            $cpu = Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'" @opt
            if ($cpu) { $perf.cpu = [int]$cpu.PercentProcessorTime }
            $dk = Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk -Filter "Name='_Total'" @opt
            if ($dk) {
                $perf.diskBusy = [math]::Min(100, [int]$dk.PercentDiskTime)
                $perf.diskRead = [int64]$dk.DiskReadBytesPersec
                $perf.diskWrite = [int64]$dk.DiskWriteBytesPersec
                $perf.diskQueue = [int]$dk.CurrentDiskQueueLength
            }
            $pi = Get-CimInstance Win32_PerfFormattedData_Counters_ProcessorInformation -Filter "Name='_Total'" @opt
            if ($pi -and $pi.PercentProcessorPerformance) { $perf.cpuPerf = [int]$pi.PercentProcessorPerformance }
            $rx = [int64]0; $tx = [int64]0; $any = $false
            foreach ($n in (Get-CimInstance Win32_PerfFormattedData_Tcpip_NetworkInterface @opt)) {
                $rx += [int64]$n.BytesReceivedPersec; $tx += [int64]$n.BytesSentPersec; $any = $true
            }
            if ($any) { $perf.netRx = $rx; $perf.netTx = $tx }
            if ($cpu -or $dk) { $perf.ready = $true; $perf.t = Get-Date }
            if ($perf.want1c) {
                $io = @{}
                foreach ($w in (Get-CimInstance Win32_Process -Filter "Name LIKE '1cv8%' OR Name='1cestart.exe'" @opt)) {
                    $io[[int]$w.ProcessId] = @{ r = [int64]$w.ReadTransferCount; w = [int64]$w.WriteTransferCount; o = [int64]$w.OtherTransferCount; p = [int]$w.ParentProcessId; f = [int64]$w.PageFaults }
                }
                $perf.io = $io
            }
            if (-not $perf.memChecked) {
                $os = Get-CimInstance Win32_OperatingSystem @opt
                if ($os) { $perf.freeMemMB = [math]::Round($os.FreePhysicalMemory / 1024); $perf.totalMemMB = [math]::Round($os.TotalVisibleMemorySize / 1024) }
            }
            $perf.lastMs = [int]((Get-Date) - $t0).TotalMilliseconds
        } catch { $perf.error = $_.Exception.Message }
        $sleep = [int]($intervalMs - ((Get-Date) - $t0).TotalMilliseconds)
        if ($sleep -gt 50) { Start-Sleep -Milliseconds $sleep }
    }
}
$perfPs = $null
try {
    $perfPs = [powershell]::Create()
    [void]$perfPs.AddScript($perfScript).AddArgument($perf).AddArgument($IntervalMs)
    [void]$perfPs.BeginInvoke()
} catch { $perf.error = 'runspace: ' + $_.Exception.Message }

# ---------------- background poller: 1C windows (hung state, dialogs) and TCP connections ----------------
$win = [hashtable]::Synchronized(@{ stop = $false; pids = @(); error = $null; netError = $null })
$winScript = {
    param($win)
    $ErrorActionPreference = 'SilentlyContinue'
    $src = @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class DoktorWin {
    private delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] private static extern bool IsHungAppWindow(IntPtr h);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr h, uint cmd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
    public static string[] Snapshot(int[] pids) {
        HashSet<uint> set = new HashSet<uint>();
        foreach (int p in pids) set.Add((uint)p);
        List<string> res = new List<string>();
        EnumProc cb = delegate(IntPtr h, IntPtr l) {
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            if (set.Contains(pid) && IsWindowVisible(h)) {
                StringBuilder sb = new StringBuilder(512);
                GetWindowTextW(h, sb, 512);
                bool owned = GetWindow(h, 4) != IntPtr.Zero;
                res.Add(pid.ToString() + "\t" + h.ToInt64().ToString() + "\t" + (IsHungAppWindow(h) ? "1" : "0") + "\t" + (owned ? "1" : "0") + "\t" + sb.ToString());
            }
            return true;
        };
        EnumWindows(cb, IntPtr.Zero);
        GC.KeepAlive(cb);
        return res.ToArray();
    }
}
"@
    $haveWin = $false
    try { Add-Type -TypeDefinition $src -Language CSharp -ErrorAction Stop; $haveWin = $true } catch { $win.error = 'Add-Type: ' + $_.Exception.Message }
    $haveNetCmd = [bool](Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue)
    $lastNet = [datetime]::MinValue
    while (-not $win.stop) {
        $pids = @($win.pids)
        if ($pids.Count -eq 0) { Start-Sleep -Milliseconds 300; continue }
        if ($haveWin) {
            try {
                $list = @()
                foreach ($line in [DoktorWin]::Snapshot([int[]]$pids)) {
                    $f = $line.Split([char]9, 5)
                    $list += @{ pid = [int]$f[0]; hwnd = [int64]$f[1]; hung = ($f[2] -eq '1'); owned = ($f[3] -eq '1'); title = $f[4] }
                }
                $win.wins = $list
                $win.wt = Get-Date
            } catch { $win.error = $_.Exception.Message }
        }
        if (((Get-Date) - $lastNet).TotalMilliseconds -ge 900) {
            $lastNet = Get-Date
            try {
                $conns = @()
                if ($haveNetCmd) {
                    foreach ($c in (Get-NetTCPConnection -OwningProcess ([uint32[]]$pids) -ErrorAction SilentlyContinue)) {
                        $st = [string]$c.State
                        if ($st -eq 'Listen' -or $st -eq 'Bound') { continue }
                        $ra = [string]$c.RemoteAddress
                        if ($ra -eq '0.0.0.0' -or $ra -eq '::') { continue }
                        $conns += @{ pid = [int]$c.OwningProcess; ra = $ra; rp = [int]$c.RemotePort; st = $st }
                    }
                } else {
                    $set = @{}
                    foreach ($p in $pids) { $set[[string]$p] = $true }
                    foreach ($line in (netstat -ano -p TCP)) {
                        $f = ($line.Trim() -split '\s+')
                        if ($f.Count -lt 5 -or $f[0] -ne 'TCP' -or -not $set.ContainsKey($f[4])) { continue }
                        $i = $f[2].LastIndexOf(':')
                        if ($i -lt 0) { continue }
                        $st = $f[3]
                        if ($st -eq 'LISTENING') { continue }
                        $st = $(switch ($st) { 'ESTABLISHED' { 'Established' } 'SYN_SENT' { 'SynSent' } 'TIME_WAIT' { 'TimeWait' } 'CLOSE_WAIT' { 'CloseWait' } default { $st } })
                        $conns += @{ pid = [int]$f[4]; ra = $f[2].Substring(0, $i).Trim('[', ']'); rp = [int]$f[2].Substring($i + 1); st = $st }
                    }
                }
                $win.conns = $conns
                $win.ct = Get-Date
            } catch { $win.netError = $_.Exception.Message }
        }
        Start-Sleep -Milliseconds 450
    }
}
$winPs = $null
try {
    $winPs = [powershell]::Create()
    [void]$winPs.AddScript($winScript).AddArgument($win)
    [void]$winPs.BeginInvoke()
} catch { $win.error = 'runspace: ' + $_.Exception.Message }

# ---------------- system CPU fallback via process times ----------------
$logical = [Environment]::ProcessorCount
$oneC = @('1cv8', '1cv8c', '1cv8s', '1cestart')
$prev = @{}
$prevTime = Get-Date
$start = Get-Date
$seq = 0
$ci = $null
try { Add-Type -AssemblyName Microsoft.VisualBasic; $ci = New-Object Microsoft.VisualBasic.Devices.ComputerInfo; [void]$ci.TotalPhysicalMemory } catch { $ci = $null }
$perf.memChecked = [bool]$ci

foreach ($p in (Get-Process)) { try { $prev[$p.Id] = $p.TotalProcessorTime.TotalSeconds } catch {} }

while ($true) {
    $tickStart = Get-Date
    $seq++
    $s = @{ seq = $seq; t = [DateTimeOffset]::Now.ToUnixTimeMilliseconds() }

    try {
        if ($ci) {
            $s.freeMemMB = [math]::Round($ci.AvailablePhysicalMemory / 1MB)
            $s.totalMemMB = [math]::Round($ci.TotalPhysicalMemory / 1MB)
        } elseif ($perf.totalMemMB) {
            $s.freeMemMB = $perf.freeMemMB
            $s.totalMemMB = $perf.totalMemMB
        }
    } catch {}

    $now = Get-Date
    $elapsed = ($now - $prevTime).TotalSeconds
    if ($elapsed -le 0) { $elapsed = 1 }
    $cur = @{}
    $deltas = @()
    $procs1c = @()
    $sumPct = 0.0
    foreach ($p in (Get-Process)) {
        $c = 0.0
        try { $c = $p.TotalProcessorTime.TotalSeconds } catch {}
        $cur[$p.Id] = $c
        $d = 0.0
        if ($prev.ContainsKey($p.Id)) { $d = $c - $prev[$p.Id] }
        if ($d -lt 0) { $d = 0 }
        $pct = [math]::Round($d / $elapsed / $logical * 100, 1)
        if ($p.Id -ne 0) { $sumPct += $pct }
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
                handles = $p.HandleCount
            }
            try { $o.threads = $p.Threads.Count } catch {}
            try { $o.started = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() } catch {}
            try { $o.path = $p.Path } catch {}
            $procs1c += $o
        }
    }
    if ($procs1c.Count -gt 0) {
        $perf.want1c = $true
        $io = $perf.io
        if ($io) {
            foreach ($o in $procs1c) {
                $w = $io[[int]$o.pid]
                if ($w) {
                    $o.ioRead = $w.r; $o.ioWrite = $w.w; $o.ioOther = $w.o; $o.parent = $w.p; $o.pageFaults = $w.f
                }
            }
        }
        $win.pids = @($procs1c | ForEach-Object { [int]$_.pid })
        if ($win.wt -and (((Get-Date) - $win.wt).TotalSeconds -lt 5)) { $s.wins = @($win.wins) }
        if ($win.ct -and (((Get-Date) - $win.ct).TotalSeconds -lt 5)) { $s.conns = @($win.conns) }
        if ($win.error) { $s.winError = [string]$win.error }
    } else { $perf.want1c = $false; $win.pids = @() }
    $s.top = @($deltas | Sort-Object { $_.cpu } -Descending | Select-Object -First 6)
    $s.procs = $procs1c
    $prev = $cur
    $prevTime = $now

    if ($perf.ready -and $perf.t -and (((Get-Date) - $perf.t).TotalSeconds -lt 10)) {
        $s.cpu = $perf.cpu
        $s.diskBusy = $perf.diskBusy
        $s.diskRead = $perf.diskRead
        $s.diskWrite = $perf.diskWrite
        $s.diskQueue = $perf.diskQueue
        $s.netRx = $perf.netRx
        $s.netTx = $perf.netTx
        if ($perf.cpuPerf) { $s.cpuPerf = $perf.cpuPerf }
        $s.perf = 'wmi'
    } else {
        # WMI perf data not ready yet: approximate total CPU from process times
        $s.cpu = [int][math]::Min(100, [math]::Round($sumPct))
        $s.perf = 'proc'
        if ($perf.error) { $s.perfError = [string]$perf.error }
    }

    Emit $s

    if (((Get-Date) - $start).TotalSeconds -gt $MaxSeconds) { break }
    $spent = ((Get-Date) - $tickStart).TotalMilliseconds
    $sleep = [int]($IntervalMs - $spent)
    if ($sleep -gt 50) { Start-Sleep -Milliseconds $sleep }
}
$perf.stop = $true
$win.stop = $true
try { if ($perfPs) { $perfPs.Stop(); $perfPs.Dispose() } } catch {}
try { if ($winPs) { $winPs.Stop(); $winPs.Dispose() } } catch {}
