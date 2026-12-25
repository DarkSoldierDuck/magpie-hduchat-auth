param(
  [int]$ParentPid = 0,
  [string]$ProcessName = 'aTrustTray',
  [string]$LogDir = '',
  [string]$TraceFile = '',
  [int]$IntervalMs = 60
)

$source = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class AtrustWindowGuard {
  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();

  private const int SW_HIDE = 0;
  private const uint SWP_NOSIZE = 0x0001;
  private const uint SWP_NOMOVE = 0x0002;
  private const uint SWP_NOZORDER = 0x0004;
  private const uint SWP_NOACTIVATE = 0x0010;
  private const uint SWP_HIDEWINDOW = 0x0080;

  private static IntPtr lastGood = IntPtr.Zero;
  private static HashSet<int> pids = new HashSet<int>();
  private static HashSet<IntPtr> allowed = new HashSet<IntPtr>();
  private static HashSet<IntPtr> pending = new HashSet<IntPtr>();
  private static string watched = "";
  private static int ticks = 0;

  private static void RefreshPids(string name) {
    HashSet<int> next = new HashSet<int>();
    Process[] procs = Process.GetProcessesByName(name);
    foreach (Process p in procs) {
      try { next.Add(p.Id); }
      catch { }
      finally { p.Dispose(); }
    }
    pids = next;
  }

  private static string ClassOf(IntPtr h) {
    StringBuilder sb = new StringBuilder(256);
    GetClassName(h, sb, sb.Capacity);
    return sb.ToString();
  }

  private static void RestoreForeground(IntPtr target) {
    if (target == IntPtr.Zero || !IsWindow(target) || !IsWindowVisible(target)) return;
    IntPtr fg = GetForegroundWindow();
    if (fg == target) return;
    uint fgPid;
    uint fgThread = GetWindowThreadProcessId(fg, out fgPid);
    uint me = GetCurrentThreadId();
    bool attached = false;
    try {
      if (fgThread != 0 && fgThread != me) attached = AttachThreadInput(me, fgThread, true);
      BringWindowToTop(target);
      SetForegroundWindow(target);
    } finally {
      if (attached) AttachThreadInput(me, fgThread, false);
    }
  }

  public static int Sweep(string processName, bool userIntent) {
    if (processName != watched) {
      watched = processName;
      pids.Clear();
      allowed.Clear();
      pending.Clear();
      ticks = 0;
    }
    if (ticks % 15 == 0) RefreshPids(processName);
    ticks++;

    if (allowed.Count > 0) {
      List<IntPtr> stale = new List<IntPtr>();
      foreach (IntPtr h in allowed) {
        if (!IsWindow(h) || !IsWindowVisible(h)) stale.Add(h);
      }
      foreach (IntPtr h in stale) allowed.Remove(h);
    }
    if (pending.Count > 0) {
      List<IntPtr> stalePending = new List<IntPtr>();
      foreach (IntPtr h in pending) {
        if (!IsWindow(h) || !IsWindowVisible(h)) stalePending.Add(h);
      }
      foreach (IntPtr h in stalePending) pending.Remove(h);
    }

    IntPtr fg = GetForegroundWindow();
    bool fgWasHidden = false;
    if (fg != IntPtr.Zero) {
      uint fgPid;
      GetWindowThreadProcessId(fg, out fgPid);
      if (!pids.Contains((int)fgPid) && IsWindowVisible(fg)) lastGood = fg;
    }

    int hidden = 0;
    EnumWindowsProc cb = delegate(IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h)) return true;
      uint wPid;
      GetWindowThreadProcessId(h, out wPid);
      if (!pids.Contains((int)wPid)) return true;
      string cls = ClassOf(h);
      if (cls == "#32768" || cls == "tooltips_class32") return true;

      if (userIntent || allowed.Contains(h)) {
        if (userIntent) allowed.Add(h);
        pending.Remove(h);
        return true;
      }
      if (pending.Add(h)) return true;

      if (h == fg) fgWasHidden = true;
      ShowWindow(h, SW_HIDE);
      SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_HIDEWINDOW);
      pending.Remove(h);
      hidden++;
      return true;
    };
    EnumWindows(cb, IntPtr.Zero);

    if (fgWasHidden) RestoreForeground(lastGood);
    return hidden;
  }
}
'@

Add-Type -TypeDefinition $source -Language CSharp

if (-not $LogDir) { $LogDir = Join-Path $env:APPDATA 'Sangfor\aTrust\logs' }
$logDir = $LogDir
$logFile = $null
$logOffset = 0
$logPending = [byte[]]@()
$userIntentUntil = [long]0

function Write-GuardTrace([string]$msg) {
  if (-not $TraceFile) { return }
  try {
    $line = '{0:HH:mm:ss.fff} {1}' -f (Get-Date), $msg
    [System.IO.File]::AppendAllText($TraceFile, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
  } catch {}
}

function Find-TrayLog {
  if (-not (Test-Path -LiteralPath $logDir)) { return $null }
  $files = @(Get-ChildItem -LiteralPath $logDir -Filter 'aTrustTray.????????.log' -ErrorAction SilentlyContinue | Sort-Object Name -Descending)
  if ($files.Count -eq 0) { return $null }
  return $files[0]
}

function Init-TrayLog {
  $script:logFile = $null
  $script:logOffset = 0
  $script:logPending = [byte[]]@()
  $f = Find-TrayLog
  if ($f) {
    $script:logFile = $f.FullName
    try {
      $share = [System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete
      $fs = [System.IO.FileStream]::new($script:logFile, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, $share)
      try { $script:logOffset = [long]$fs.Length } finally { $fs.Dispose() }
    } catch {
      $script:logOffset = [long]$f.Length
    }
    Write-GuardTrace ("init file=" + $script:logFile + " offset=" + $script:logOffset)
  } else {
    Write-GuardTrace "init no log file"
  }
}

function Read-TrayLogTrigger {
  $f = Find-TrayLog
  if (-not $f) { return $false }
  if ($f.FullName -ne $script:logFile) {
    $script:logFile = $f.FullName
    $script:logOffset = 0
    $script:logPending = [byte[]]@()
  }
  $fs = $null
  try {
    $share = [System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete
    $fs = [System.IO.FileStream]::new($script:logFile, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, $share)
    $fileSize = [long]$fs.Length
    if ($fileSize -lt $script:logOffset) {
      $script:logOffset = 0
      $script:logPending = [byte[]]@()
    }
    if ($fileSize -le $script:logOffset) { return $false }
    [void]$fs.Seek($script:logOffset, [System.IO.SeekOrigin]::Begin)
    $count = [int]($fileSize - $script:logOffset)
    $chunk = New-Object byte[] $count
    $read = $fs.Read($chunk, 0, $count)
    $script:logOffset += $read
    if ($read -le 0) { return $false }
    $pending = $script:logPending
    $total = New-Object byte[] ($pending.Length + $read)
    if ($pending.Length -gt 0) { [Array]::Copy($pending, 0, $total, 0, $pending.Length) }
    [Array]::Copy($chunk, 0, $total, $pending.Length, $read)
    $lastNl = -1
    for ($i = $total.Length - 1; $i -ge 0; $i--) {
      if ($total[$i] -eq 10) { $lastNl = $i; break }
    }
    if ($lastNl -lt 0) {
      $script:logPending = $total
      return $false
    }
    $completeLen = $lastNl + 1
    $text = [System.Text.Encoding]::UTF8.GetString($total, 0, $completeLen)
    $remain = $total.Length - $completeLen
    if ($remain -gt 0) {
      $rem = New-Object byte[] $remain
      [Array]::Copy($total, $completeLen, $rem, 0, $remain)
      $script:logPending = $rem
    } else {
      $script:logPending = [byte[]]@()
    }
    $matched = ($text -match '\[tray_view\] tray click|\[tray_view\] tray double click time|recv second-instance|\[onSecondInstanc\]')
    if ($TraceFile -and ($matched -or $text -match 'tray_view|second-instance')) {
      $short = $text.Substring([Math]::Max(0, $text.Length - 200))
      $short = ($short -replace "`r?`n", ' | ').Trim()
      Write-GuardTrace ("read=$read matched=$matched text=" + $short)
    }
    return $matched
  } catch {
    Write-GuardTrace ("read failed: " + $_.Exception.Message)
    return $false
  } finally {
    if ($fs) { $fs.Dispose() }
  }
}

Init-TrayLog

while ($true) {
  if ($ParentPid -gt 0) {
    try {
      $parent = [System.Diagnostics.Process]::GetProcessById($ParentPid)
      if ($parent.HasExited) { break }
    } catch {
      break
    }
  }
  try {
    if (Read-TrayLogTrigger) {
      $userIntentUntil = [DateTime]::UtcNow.Ticks + [TimeSpan]::TicksPerSecond * 15
      Write-GuardTrace 'trigger matched, allow windows for 15s'
    }
    $intent = [DateTime]::UtcNow.Ticks -lt $userIntentUntil
    $hidden = [AtrustWindowGuard]::Sweep($ProcessName, $intent)
    if ($hidden -gt 0) { Write-GuardTrace "hidden=$hidden" }
  } catch {
    Write-GuardTrace ("loop failed: " + $_.Exception.Message)
  }
  Start-Sleep -Milliseconds $IntervalMs
}