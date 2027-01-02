# Программа человека рядом с окном Liver — для проверки прав окна (check-window-rights.mjs, только CI).
# -Watch: перехватывает клавиатуру, как программа снимков экрана (низкоуровневый перехват), потом двигает окно процесса
# -Window, как раскладка окон, и пишет в -Out, что вышло. Работает с обычными правами.
# Без -Watch: рука человека — выводит это окно вперёд и нажимает клавишу. Работает с правами администратора: настоящее
# нажатие доходит до любого окна, и мешать ему права проверки не должны.
param([Parameter(Mandatory)][int]$Window, [Parameter(Mandatory)][string]$Out, [switch]$Watch)
$ErrorActionPreference = 'Stop'

Add-Type -ReferencedAssemblies System.Windows.Forms -Language CSharp -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public static class WindowNeighbour {
  delegate IntPtr HookProc(int code, IntPtr message, IntPtr data);
  delegate bool EnumProc(IntPtr h, IntPtr param);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int id, HookProc proc, IntPtr module, uint thread);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc found, IntPtr param);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT rect);
  [DllImport("user32.dll", SetLastError = true)] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int height, uint flags);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
  const int WH_KEYBOARD_LL = 13, WM_KEYDOWN = 0x100;
  const byte VK_F15 = 0x7E, VK_MENU = 0x12;
  const uint KEYUP = 2, SWP_NOSIZE = 1, SWP_NOZORDER = 4, SWP_NOACTIVATE = 0x10;
  const int SHIFT = 40, MIN_SIDE = 200;

  static IntPtr Find(uint owner) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, param) => {
      uint pid; RECT r;
      GetWindowThreadProcessId(h, out pid);
      if (pid != owner || !IsWindowVisible(h) || !GetWindowRect(h, out r) || r.Right - r.Left < MIN_SIDE || r.Bottom - r.Top < MIN_SIDE) return true;
      found = h;
      return false;
    }, IntPtr.Zero);
    if (found == IntPtr.Zero) throw new Exception("no window of process " + owner);
    return found;
  }

  public static string Watch(uint pid, string ready, string pressed, int waitMs) {
    IntPtr window = Find(pid);
    int seen = 0;
    HookProc proc = (code, message, data) => {
      if (code >= 0 && (int)message == WM_KEYDOWN && Marshal.ReadInt32(data) == VK_F15) seen++;
      return CallNextHookEx(IntPtr.Zero, code, message, data);
    };
    IntPtr hook = SetWindowsHookEx(WH_KEYBOARD_LL, proc, GetModuleHandle(null), 0);
    if (hook == IntPtr.Zero) throw new Exception("hook: " + Marshal.GetLastWin32Error());
    File.WriteAllText(ready, "");
    for (var clock = Stopwatch.StartNew(); !File.Exists(pressed); Thread.Sleep(10)) {
      Application.DoEvents();
      if (clock.ElapsedMilliseconds > waitMs) throw new Exception("nobody pressed the key");
    }
    for (var clock = Stopwatch.StartNew(); clock.ElapsedMilliseconds < 1000; Thread.Sleep(10)) Application.DoEvents();
    UnhookWindowsHookEx(hook);
    GC.KeepAlive(proc);
    RECT before, after;
    GetWindowRect(window, out before);
    bool allowed = SetWindowPos(window, IntPtr.Zero, before.Left + SHIFT, before.Top + SHIFT, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
    int error = allowed ? 0 : Marshal.GetLastWin32Error();
    Thread.Sleep(500);
    GetWindowRect(window, out after);
    return String.Format("{{\"seen\":{0},\"moved\":{1},\"error\":{2}}}", seen, after.Left == before.Left + SHIFT && after.Top == before.Top + SHIFT ? "true" : "false", error);
  }

  public static void Press(uint pid, int times) {
    IntPtr window = Find(pid);
    for (int i = 0; GetForegroundWindow() != window; i++) {
      if (i == 20) throw new Exception("the window did not come forward");
      // Нажатый Alt снимает запрет Windows на смену окна в фокусе.
      keybd_event(VK_MENU, 0, 0, UIntPtr.Zero);
      SetForegroundWindow(window);
      keybd_event(VK_MENU, 0, KEYUP, UIntPtr.Zero);
      Thread.Sleep(250);
    }
    for (int i = 0; i < times; i++) {
      keybd_event(VK_F15, 0, 0, UIntPtr.Zero);
      Thread.Sleep(50);
      keybd_event(VK_F15, 0, KEYUP, UIntPtr.Zero);
      Thread.Sleep(50);
    }
    if (GetForegroundWindow() != window) throw new Exception("the window lost focus");
  }
}
'@

if ($Watch) {
  $answer = try { [WindowNeighbour]::Watch($Window, "$Out.ready", "$Out.pressed", 60000) } catch { ConvertTo-Json -Compress @{ failed = "$_" } }
  [IO.File]::WriteAllText("$Out.part", $answer)
  Move-Item "$Out.part" $Out
} else {
  try { [WindowNeighbour]::Press($Window, 3) } finally { [IO.File]::WriteAllText("$Out.pressed", '') }
}
