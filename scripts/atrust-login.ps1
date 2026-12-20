param(
  [string]$CredentialPath = (Join-Path $env:LOCALAPPDATA 'magpie-hduchat-auth\credential.bin'),
  [int]$TimeoutSeconds = 35,
  [switch]$CredentialStdin
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security

$native = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class Native {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }
  public static void Click(int x, int y) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(120);
    mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(60);
    mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(180);
  }
  public static void SelectAll() {
    keybd_event(0x11, 0, 0, UIntPtr.Zero);
    keybd_event(0x41, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(40);
    keybd_event(0x41, 0, 2, UIntPtr.Zero);
    keybd_event(0x11, 0, 2, UIntPtr.Zero);
    System.Threading.Thread.Sleep(80);
  }
  public static void TypeText(string text) {
    foreach (char ch in text) {
      INPUT[] pair = new INPUT[2];
      pair[0].type = 1; pair[0].u.ki.wScan = ch; pair[0].u.ki.dwFlags = 0x0004;
      pair[1].type = 1; pair[1].u.ki.wScan = ch; pair[1].u.ki.dwFlags = 0x0004 | 0x0002;
      SendInput(2, pair, Marshal.SizeOf(typeof(INPUT)));
      System.Threading.Thread.Sleep(25);
    }
  }
}
'@
Add-Type -TypeDefinition $native
[Native]::SetProcessDPIAware() | Out-Null

function Get-Adapter {
  Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq 'aTrustVNIC' -or $_.InterfaceDescription -match 'aTrust' } | Select-Object -First 1
}
function Test-Connected {
  $a = Get-Adapter
  return [bool]($a -and $a.Status -match '^(Up|Connected)$')
}
function Write-Result($obj) {
  $obj | ConvertTo-Json -Compress
}

if (Test-Connected) { Write-Result @{ status = 'already_connected'; adapter = 'aTrustVNIC' }; exit 0 }

$install = 'C:\Program Files (x86)\Sangfor\aTrust'
$tray = Join-Path $install 'aTrustTray\aTrustTray.exe'
if (-not (Test-Path -LiteralPath $tray)) { Write-Result @{ status = 'not_installed' }; exit 2 }

$plain = $null
try {
  if ($CredentialStdin) {
    $reader = New-Object IO.StreamReader([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
    $plain = $reader.ReadToEnd()
  } else {
    if (-not (Test-Path -LiteralPath $CredentialPath)) { Write-Result @{ status = 'no_credentials' }; exit 3 }
    $raw = [IO.File]::ReadAllBytes($CredentialPath)
    $bytes = [Security.Cryptography.ProtectedData]::Unprotect($raw, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    $plain = [Text.Encoding]::UTF8.GetString($bytes)
  }
  $cred = $plain | ConvertFrom-Json
  if (-not $cred.username -or -not $cred.password) { Write-Result @{ status = 'no_credentials' }; exit 3 }

  Start-Process -FilePath $tray -ArgumentList '--', '--show' | Out-Null

  $script:found = $null
  $script:rect = $null
  $trayPids = @()
  $waitUntil = (Get-Date).AddSeconds(12)
  while ((Get-Date) -lt $waitUntil -and -not $script:found) {
    $trayPids = @(Get-Process -Name 'aTrustTray' -ErrorAction SilentlyContinue | ForEach-Object Id)
    $script:found = [IntPtr]::Zero
    [Native]::EnumWindows({
      param($h, $l)
      if (-not [Native]::IsWindowVisible($h)) { return $true }
      $p = 0
      [Native]::GetWindowThreadProcessId($h, [ref]$p) | Out-Null
      if ($trayPids -notcontains $p) { return $true }
      $sb = New-Object Text.StringBuilder 256
      [Native]::GetWindowText($h, $sb, 256) | Out-Null
      $cb = New-Object Text.StringBuilder 256
      [Native]::GetClassName($h, $cb, 256) | Out-Null
      $r = New-Object Native+RECT
      [Native]::GetWindowRect($h, [ref]$r) | Out-Null
      $w = $r.R - $r.L; $hgt = $r.B - $r.T
      if ($cb.ToString() -eq 'Chrome_WidgetWin_1' -and $w -ge 600 -and $hgt -ge 400) {
        $script:found = $h
        $script:rect = $r
        return $false
      }
      return $true
    }, [IntPtr]::Zero) | Out-Null
    if ($script:found -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 300 }
  }
  if ($script:found -eq [IntPtr]::Zero) { Write-Result @{ status = 'window_not_found' }; exit 4 }

  [Native]::ShowWindow($script:found, 9) | Out-Null
  [Native]::SetForegroundWindow($script:found) | Out-Null
  [Native]::BringWindowToTop($script:found) | Out-Null
  Start-Sleep -Milliseconds 1600
  [Native]::GetWindowRect($script:found, [ref]$script:rect) | Out-Null
  $r = $script:rect
  $w = $r.R - $r.L; $h = $r.B - $r.T
  $x = [int]($r.L + $w * 0.767)
  $yUser = [int]($r.T + $h * 0.353)
  $yPass = [int]($r.T + $h * 0.458)
  $yBtn = [int]($r.T + $h * 0.621)

  [Native]::Click($x, $yUser)
  [Native]::SelectAll()
  [Native]::TypeText([string]$cred.username)
  Start-Sleep -Milliseconds 200
  [Native]::Click($x, $yPass)
  [Native]::SelectAll()
  [Native]::TypeText([string]$cred.password)
  Start-Sleep -Milliseconds 250
  [Native]::Click($x, $yBtn)

  $until = (Get-Date).AddSeconds($TimeoutSeconds)
  while ((Get-Date) -lt $until) {
    if (Test-Connected) {
      Start-Sleep -Milliseconds 600
      if (Test-Connected) { Write-Result @{ status = 'connected'; adapter = 'aTrustVNIC' }; exit 0 }
    }
    Start-Sleep -Milliseconds 700
  }
  Write-Result @{ status = 'timeout'; hint = 'check_captcha_or_2fa' }; exit 5
} catch {
  Write-Result @{ status = 'error'; message = $_.Exception.Message }; exit 1
} finally {
  $plain = $null; $bytes = $null; $raw = $null
  if ($cred) { $cred.password = $null }
}