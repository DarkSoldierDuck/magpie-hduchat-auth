param(
  [int]$ParentPid = 0,
  [string]$ProcessName = 'aTrustTray',
  [int]$IntervalMs = 70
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

  public static int Sweep(string processName) {
    if (processName != watched) { watched = processName; pids.Clear(); ticks = 0; }
    if (ticks % 15 == 0) RefreshPids(processName);
    ticks++;

    IntPtr fg = GetForegroundWindow();
    bool fgWasGuarded = false;
    if (fg != IntPtr.Zero) {
      uint fgPid;
      GetWindowThreadProcessId(fg, out fgPid);
      if (pids.Contains((int)fgPid)) fgWasGuarded = true;
      else if (IsWindowVisible(fg)) lastGood = fg;
    }

    int hidden = 0;
    EnumWindowsProc cb = delegate(IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h)) return true;
      uint wPid;
      GetWindowThreadProcessId(h, out wPid);
      if (!pids.Contains((int)wPid)) return true;
      string cls = ClassOf(h);
      if (cls == "#32768" || cls == "tooltips_class32") return true;
      if (h == fg) fgWasGuarded = true;
      ShowWindow(h, SW_HIDE);
      SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_HIDEWINDOW);
      hidden++;
      return true;
    };
    EnumWindows(cb, IntPtr.Zero);

    if (fgWasGuarded) RestoreForeground(lastGood);
    return hidden;
  }
}
'@

Add-Type -TypeDefinition $source -Language CSharp

while ($true) {
  if ($ParentPid -gt 0) {
    try {
      $parent = [System.Diagnostics.Process]::GetProcessById($ParentPid)
      if ($parent.HasExited) { break }
    } catch {
      break
    }
  }
  try { [void][AtrustWindowGuard]::Sweep($ProcessName) } catch {}
  Start-Sleep -Milliseconds $IntervalMs
}