# 1C-Doktor: virtual machine detection and real disk latency probe (dot-sourced by collect.ps1 and server.ps1).
# NOTE: keep this file ASCII-only (Windows PowerShell 5.1 compatibility).

# ---------------- virtual machine ----------------
$script:VirtualDiskModel = 'Virtual|VMware|QEMU|VBOX|VirtIO|Red Hat|XENSRC|Xen|PVDISK|NUTANIX|VDISK|Amazon Elastic|PersistentDisk|Google|Hyper-V|Msft'

function Get-VmInfo {
    $vm = @{ isVirtual = $false; hypervisor = ''; controllers = @(); drivers = @(); services = @{} }
    try {
        $cs = Get-CimInstance Win32_ComputerSystem
        $bios = Get-CimInstance Win32_BIOS
        $vm.manufacturer = [string]$cs.Manufacturer
        $vm.model = [string]$cs.Model
        $vm.bios = (@([string]$bios.Manufacturer, [string]$bios.SMBIOSBIOSVersion) -join ' ').Trim()
        $all = "$($cs.Manufacturer) | $($cs.Model) | $($bios.Manufacturer) | $($bios.SMBIOSBIOSVersion) | $(@($bios.BIOSVersion) -join ' ')"
        $hv = ''
        if ($all -match 'VMware') { $hv = 'vmware' }
        elseif ($all -match 'VirtualBox|innotek|VBOX') { $hv = 'virtualbox' }
        elseif ($all -match 'Parallels') { $hv = 'parallels' }
        elseif ($all -match 'Amazon EC2') { $hv = 'aws' }
        elseif ($all -match 'Google Compute|Google') { $hv = 'gcp' }
        elseif ($all -match 'Nutanix|AHV') { $hv = 'nutanix' }
        elseif ($all -match 'Xen|HVM domU') { $hv = 'xen' }
        elseif ($all -match 'QEMU|KVM|Bochs|SeaBIOS|Proxmox|oVirt|RHEV|OpenStack|BHYVE|Standard PC \(') { $hv = 'kvm' }
        elseif ([string]$cs.Manufacturer -match 'Microsoft' -and [string]$cs.Model -match 'Virtual') {
            $hv = 'hyperv'
            try {
                $tag = [string](Get-CimInstance Win32_SystemEnclosure | Select-Object -First 1).SMBIOSAssetTag
                if ($tag -eq '7783-7084-3265-9085-8269-3286-77') { $hv = 'azure' }
            } catch {}
        }
        elseif ([string]$cs.Model -match 'Virtual') { $hv = 'other' }
        $vm.hypervisor = $hv
        $vm.isVirtual = [bool]$hv
    } catch { $vm.error = $_.Exception.Message }
    if (-not $vm.isVirtual) { return $vm }
    # storage controllers (emulated IDE/SATA/LSI vs paravirtual PVSCSI/VirtIO/NVMe)
    try {
        $ctl = @()
        foreach ($x in (Get-CimInstance Win32_SCSIController -OperationTimeoutSec 15)) { $ctl += [string]$x.Name }
        foreach ($x in (Get-CimInstance Win32_IDEController -OperationTimeoutSec 15)) { $ctl += [string]$x.Name }
        $vm.controllers = @($ctl | Where-Object { $_ } | Select-Object -Unique)
    } catch {}
    # paravirtual drivers present in the guest
    $drv = @()
    foreach ($n in @('vioscsi', 'viostor', 'netkvm', 'balloon', 'pvscsi', 'vmxnet3ndis6', 'vmxnet3', 'vmmemctl', 'storvsc', 'netvsc', 'xenvbd', 'xennet', 'stornvme')) {
        if (Test-Path ('HKLM:\SYSTEM\CurrentControlSet\Services\' + $n)) { $drv += $n }
    }
    $vm.drivers = $drv
    # guest tools / agents
    foreach ($n in @('VMTools', 'QEMU-GA', 'BalloonService', 'VBoxService', 'xenagent', 'XenSvc', 'prl_tools', 'vmicheartbeat', 'vmicguestinterface', 'vmicvss')) {
        try { $s = Get-Service -Name $n -ErrorAction Stop; $vm.services[$n] = [string]$s.Status } catch {}
    }
    # Hyper-V dynamic memory: the counter set exists only when dynamic memory is enabled for this VM
    try {
        $dm = Get-CimInstance Win32_PerfRawData_BalancerStats_HyperVDynamicMemoryIntegrationService -OperationTimeoutSec 10 -ErrorAction Stop | Select-Object -First 1
        if ($dm) {
            $vm.dynamicMemory = $true
            foreach ($p in $dm.CimInstanceProperties) { if ($p.Name -match 'Memory') { $vm['dm' + $p.Name] = $p.Value } }
        }
    } catch {}
    # VMware Tools guest counters: ballooned memory, limits, reservation
    if ($vm.hypervisor -eq 'vmware') {
        try {
            $vmem = Get-CimInstance Win32_PerfRawData_vmGuestLib_VMem -OperationTimeoutSec 10 -ErrorAction Stop | Select-Object -First 1
            if ($vmem) {
                $o = @{}
                foreach ($p in $vmem.CimInstanceProperties) { if ($p.Name -match 'Balloon|Limit|Reservation|Swapped') { $o[$p.Name] = $p.Value } }
                $vm.vmwareMem = $o
            }
        } catch {}
        try {
            $vcpu = Get-CimInstance Win32_PerfRawData_vmGuestLib_VCPU -OperationTimeoutSec 10 -ErrorAction Stop | Select-Object -First 1
            if ($vcpu) {
                $o = @{}
                foreach ($p in $vcpu.CimInstanceProperties) { if ($p.Name -match 'Limit|Reservation|Stolen|Shares') { $o[$p.Name] = $p.Value } }
                $vm.vmwareCpu = $o
            }
        } catch {}
    }
    return $vm
}

# ---------------- disk latency probe ----------------
#
# The media type reported by Windows is unreliable in virtual machines (Hyper-V reports "Unspecified",
# VMware and KVM usually report "HDD" even on SSD/NVMe storage). So the speed is measured:
#   read  - random 4 KB reads with FILE_FLAG_NO_BUFFERING from existing large files (bypasses the Windows cache;
#           files that were not just written, so the drive's own cache rarely helps);
#   write - random 4 KB write-through writes into a 16 MB temporary file (deleted on close).
# Typical medians: NVMe/SSD 0.05-0.5 ms, SSD storage behind a hypervisor 0.2-1.5 ms, HDD/RAID of HDD 4-20 ms.

$script:DiskProbeReady = $false
function Initialize-DiskProbe {
    if ($script:DiskProbeReady) { return $true }
    $src = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class DoktorDiskProbe {
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr sa, uint disp, uint flags, IntPtr tmpl);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool ReadFile(SafeFileHandle h, IntPtr buf, uint n, out uint done, IntPtr ov);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool WriteFile(SafeFileHandle h, IntPtr buf, uint n, out uint done, IntPtr ov);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetFilePointerEx(SafeFileHandle h, long dist, out long pos, uint method);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileSizeEx(SafeFileHandle h, out long size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr VirtualAlloc(IntPtr addr, UIntPtr size, uint type, uint protect);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool VirtualFree(IntPtr addr, UIntPtr size, uint type);
    const uint GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000, SHARE_ALL = 7, OPEN_EXISTING = 3, CREATE_NEW = 1;
    const uint NO_BUFFERING = 0x20000000, WRITE_THROUGH = 0x80000000, DELETE_ON_CLOSE = 0x04000000, RANDOM_ACCESS = 0x10000000;
    const int BLOCK = 4096;

    public static double[] Read(string[] files, int count, int budgetMs) {
        List<double> res = new List<double>();
        List<SafeFileHandle> hs = new List<SafeFileHandle>();
        List<long> sizes = new List<long>();
        foreach (string f in files) {
            SafeFileHandle h = CreateFileW(f, GENERIC_READ, SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, NO_BUFFERING | RANDOM_ACCESS, IntPtr.Zero);
            if (h.IsInvalid) continue;
            long sz;
            if (!GetFileSizeEx(h, out sz) || sz < BLOCK * 256L) { h.Dispose(); continue; }
            hs.Add(h); sizes.Add(sz);
        }
        if (hs.Count == 0) return res.ToArray();
        IntPtr buf = VirtualAlloc(IntPtr.Zero, new UIntPtr((uint)BLOCK), 0x3000, 4);
        try {
            Random rnd = new Random();
            Stopwatch total = Stopwatch.StartNew();
            for (int i = 0; i < count && total.ElapsedMilliseconds < budgetMs; i++) {
                int k = rnd.Next(hs.Count);
                long blocks = sizes[k] / BLOCK;
                long off = (long)(rnd.NextDouble() * (blocks - 1)) * BLOCK;
                long pos; uint done;
                if (!SetFilePointerEx(hs[k], off, out pos, 0)) break;
                Stopwatch sw = Stopwatch.StartNew();
                bool ok = ReadFile(hs[k], buf, (uint)BLOCK, out done, IntPtr.Zero);
                sw.Stop();
                if (!ok) break;
                res.Add(sw.Elapsed.TotalMilliseconds);
            }
        } finally {
            VirtualFree(buf, UIntPtr.Zero, 0x8000);
            foreach (SafeFileHandle h in hs) h.Dispose();
        }
        return res.ToArray();
    }

    public static double[] Write(string dir, int count, int budgetMs) {
        const int SIZE = 16 * 1024 * 1024, CHUNK = 1024 * 1024;
        List<double> res = new List<double>();
        string path = System.IO.Path.Combine(dir, "1c-doktor-disktest-" + Guid.NewGuid().ToString("N").Substring(0, 12) + ".tmp");
        SafeFileHandle h = CreateFileW(path, GENERIC_READ | GENERIC_WRITE, 0, IntPtr.Zero, CREATE_NEW, NO_BUFFERING | WRITE_THROUGH | DELETE_ON_CLOSE | RANDOM_ACCESS, IntPtr.Zero);
        if (h.IsInvalid) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        IntPtr buf = VirtualAlloc(IntPtr.Zero, new UIntPtr((uint)CHUNK), 0x3000, 4);
        try {
            uint done;
            for (int i = 0; i < SIZE / CHUNK; i++) {
                if (!WriteFile(h, buf, (uint)CHUNK, out done, IntPtr.Zero)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            }
            Random rnd = new Random();
            Stopwatch total = Stopwatch.StartNew();
            for (int i = 0; i < count && total.ElapsedMilliseconds < budgetMs; i++) {
                long off = (long)rnd.Next(SIZE / BLOCK) * BLOCK;
                long pos;
                if (!SetFilePointerEx(h, off, out pos, 0)) break;
                Stopwatch sw = Stopwatch.StartNew();
                bool ok = WriteFile(h, buf, (uint)BLOCK, out done, IntPtr.Zero);
                sw.Stop();
                if (!ok) break;
                res.Add(sw.Elapsed.TotalMilliseconds);
            }
        } finally {
            h.Dispose();
            VirtualFree(buf, UIntPtr.Zero, 0x8000);
        }
        return res.ToArray();
    }
}
'@
    try {
        if (-not ('DoktorDiskProbe' -as [type])) { Add-Type -TypeDefinition $src -Language CSharp -ErrorAction Stop }
        $script:DiskProbeReady = $true
    } catch { $script:DiskProbeError = $_.Exception.Message }
    return $script:DiskProbeReady
}

function Get-LatencyStats($values) {
    $s = @($values | Sort-Object)
    if ($s.Count -eq 0) { return $null }
    return @{
        n   = $s.Count
        med = [math]::Round([double]$s[[int][math]::Floor(($s.Count - 1) / 2)], 3)
        p90 = [math]::Round([double]$s[[int][math]::Floor(($s.Count - 1) * 0.9)], 3)
        min = [math]::Round([double]$s[0], 3)
    }
}

# Large existing files on a volume to read from: given files, large files inside given folders,
# system DLLs on the system volume, finally large files near the root of the volume
function Get-ProbeReadFiles([string]$letter, [string[]]$extra) {
    $out = New-Object System.Collections.ArrayList
    $min = 4MB
    foreach ($f in @($extra)) {
        if (-not $f -or $out.Count -ge 8) { continue }
        if ($f.Substring(0, 1).ToUpperInvariant() -ne $letter) { continue }
        if (Test-Path -LiteralPath $f -PathType Leaf) { [void]$out.Add($f); continue }
        if (Test-Path -LiteralPath $f -PathType Container) {
            try {
                foreach ($fi in (Get-ChildItem -LiteralPath $f -File -Recurse -Depth 3 -ErrorAction SilentlyContinue | Select-Object -First 3000 | Where-Object { $_.Length -gt $min } | Select-Object -First 4)) { [void]$out.Add($fi.FullName) }
            } catch {}
        }
    }
    $sysLetter = ([string]$env:SystemRoot).Substring(0, 1).ToUpperInvariant()
    if ($letter -eq $sysLetter -and $out.Count -lt 4) {
        try {
            foreach ($fi in (Get-ChildItem -LiteralPath (Join-Path $env:SystemRoot 'System32') -File -ErrorAction Stop | Where-Object { $_.Length -gt 8MB } | Sort-Object Length -Descending | Select-Object -First 6)) { [void]$out.Add($fi.FullName) }
        } catch {}
    }
    if ($out.Count -eq 0) {
        try {
            foreach ($fi in (Get-ChildItem -LiteralPath ($letter + ':\') -File -Recurse -Depth 2 -ErrorAction SilentlyContinue | Select-Object -First 3000 | Where-Object { $_.Length -gt $min } | Select-Object -First 4)) { [void]$out.Add($fi.FullName) }
        } catch {}
    }
    return @($out | Select-Object -Unique | Select-Object -First 8)
}

# $targets: list of @{ letter = 'C'; readFiles = @(files or folders); writeDirs = @(folders, first writable wins) }
function Invoke-DiskProbe($targets) {
    $res = @{}
    if (-not (Initialize-DiskProbe)) { return @{ error = [string]$script:DiskProbeError } }
    foreach ($t in @($targets)) {
        $L = ([string]$t.letter).ToUpperInvariant()
        if (-not $L -or $res.ContainsKey($L)) { continue }
        $o = @{ letter = $L }
        try {
            $files = @(Get-ProbeReadFiles $L @($t.readFiles))
            $o.readFiles = $files.Count
            if ($files.Count -gt 0) { $o.read = Get-LatencyStats ([DoktorDiskProbe]::Read([string[]]$files, 160, 1500)) }
        } catch { $o.readError = $_.Exception.Message }
        $dirs = @($t.writeDirs) + @($L + ':\')
        foreach ($wd in $dirs) {
            if (-not $wd -or ([string]$wd).Substring(0, 1).ToUpperInvariant() -ne $L) { continue }
            if (-not (Test-Path -LiteralPath $wd -PathType Container)) { continue }
            try { $o.write = Get-LatencyStats ([DoktorDiskProbe]::Write([string]$wd, 80, 1500)); $o.remove('writeError'); break } catch { $o.writeError = $_.Exception.Message }
        }
        $res[$L] = $o
    }
    return $res
}
