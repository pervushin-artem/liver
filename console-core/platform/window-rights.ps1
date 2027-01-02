# Права окна Liver на Windows (window-rights.mjs). Три работы:
# -Ids — уровни прав процессов, строками «номер уровень»: 8192 — обычные права, 12288 — администратор, -1 — не узнать.
#   Первая строка, «shell уровень», — Проводник, который держит рабочий стол: с его правами работают программы человека.
# -Ids … -DropIcons — убрать значки этих процессов у часов. Закрытая снаружи программа своих не убирает, и Проводник
#   показывает их, пока по ним не проведут мышью.
# -Launch — запустить программу с правами Проводника; что и откуда — переменными LIVER_LAUNCH_*: в них, в отличие от
#   командной строки, ничего не надо экранировать.
param([string]$Ids, [switch]$DropIcons, [switch]$Launch)
$ErrorActionPreference = 'Stop'

Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class LiverWindowRights {
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr info, int len, out int needed);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthority(IntPtr sid, uint n);
  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000, TOKEN_QUERY = 0x0008;
  const int TOKEN_INTEGRITY_LEVEL = 25;

  public static int Level(uint pid) {
    IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (process == IntPtr.Zero) return -1;
    try {
      IntPtr token;
      if (!OpenProcessToken(process, TOKEN_QUERY, out token)) return -1;
      try {
        int size;
        GetTokenInformation(token, TOKEN_INTEGRITY_LEVEL, IntPtr.Zero, 0, out size);
        if (size <= 0) return -1;
        IntPtr info = Marshal.AllocHGlobal(size);
        try {
          if (!GetTokenInformation(token, TOKEN_INTEGRITY_LEVEL, info, size, out size)) return -1;
          IntPtr sid = Marshal.ReadIntPtr(info);
          return Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(Marshal.ReadByte(GetSidSubAuthorityCount(sid)) - 1)));
        } finally { Marshal.FreeHGlobal(info); }
      } finally { CloseHandle(token); }
    } finally { CloseHandle(process); }
  }

  [DllImport("user32.dll")] static extern IntPtr GetShellWindow();

  static uint ShellPid() {
    uint pid;
    GetWindowThreadProcessId(GetShellWindow(), out pid);
    return pid;
  }

  public static int ShellLevel() {
    uint pid = ShellPid();
    return pid == 0 ? -1 : Level(pid);
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct STARTUPINFO {
    public int cb; public string reserved, desktop, title; public int x, y, width, height, columns, rows, fill, flags;
    public short show, reservedSize; public IntPtr reservedData, input, output, error;
  }
  [StructLayout(LayoutKind.Sequential)] public struct PROCESS_INFORMATION { public IntPtr process, thread; public int pid, tid; }
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool DuplicateTokenEx(IntPtr token, uint access, IntPtr attributes, int level, int type, out IntPtr copy);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessWithTokenW(IntPtr token, uint logon, string program, StringBuilder line, uint flags, IntPtr environment, string folder, ref STARTUPINFO start, out PROCESS_INFORMATION started);
  const uint TOKEN_ASSIGN_PRIMARY = 1, TOKEN_DUPLICATE = 2, TOKEN_ADJUST_DEFAULT = 0x80, TOKEN_ADJUST_SESSIONID = 0x100;
  const int SECURITY_IMPERSONATION = 2, TOKEN_PRIMARY = 1, HIGH_INTEGRITY = 0x3000;

  static void Check(bool done, string step) { if (!done) throw new Exception(step + ": " + new Win32Exception().Message); }

  public static void Launch(string program, string arguments, string folder, int waitMs) {
    for (var clock = Stopwatch.StartNew(); ShellPid() == 0; Thread.Sleep(500)) if (clock.ElapsedMilliseconds > waitMs) throw new Exception("no desktop");
    // Проводник может работать под другой учётной записью: Liver открыли именем другого администратора.
    // Не дали — своему Проводнику это и не нужно, а о чужом скажет OpenProcess.
    try { Process.EnterDebugMode(); } catch (Win32Exception) { }
    uint pid = ShellPid();
    if (Level(pid) >= HIGH_INTEGRITY) throw new Exception("the desktop runs as administrator too");
    IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    Check(process != IntPtr.Zero, "OpenProcess");
    IntPtr token = IntPtr.Zero, copy = IntPtr.Zero;
    try {
      Check(OpenProcessToken(process, TOKEN_DUPLICATE, out token), "OpenProcessToken");
      Check(DuplicateTokenEx(token, TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT | TOKEN_ADJUST_SESSIONID, IntPtr.Zero, SECURITY_IMPERSONATION, TOKEN_PRIMARY, out copy), "DuplicateTokenEx");
      var start = new STARTUPINFO();
      start.cb = Marshal.SizeOf(start);
      PROCESS_INFORMATION started;
      Check(CreateProcessWithTokenW(copy, 0, program, new StringBuilder("\"" + program + "\" " + arguments), 0, IntPtr.Zero, folder, ref start, out started), "CreateProcessWithTokenW");
      CloseHandle(started.thread);
      CloseHandle(started.process);
    } finally {
      if (copy != IntPtr.Zero) CloseHandle(copy);
      if (token != IntPtr.Zero) CloseHandle(token);
      CloseHandle(process);
    }
  }

  delegate bool EnumProc(IntPtr h, IntPtr param);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc found, IntPtr param);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder name, int size);
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct NOTIFYICONDATA {
    public int cbSize; public IntPtr hWnd; public uint uID; public uint uFlags; public uint uCallbackMessage; public IntPtr hIcon;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string szTip;
    public uint dwState; public uint dwStateMask;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string szInfo;
    public uint uVersion;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string szInfoTitle;
    public uint dwInfoFlags; public Guid guidItem; public IntPtr hBalloonIcon;
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern bool Shell_NotifyIcon(uint message, ref NOTIFYICONDATA data);
  const uint NIM_DELETE = 2;
  // Окно, которому Electron вешает значки; номера — по порядку, с двух.
  const string ICON_WINDOW = "Electron_NotifyIconHostWindow";
  const uint ICON_IDS = 8;

  public static int DropIcons(uint[] pids) {
    int dropped = 0;
    EnumWindows((h, param) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      var name = new StringBuilder(64);
      GetClassName(h, name, name.Capacity);
      if (Array.IndexOf(pids, pid) < 0 || name.ToString() != ICON_WINDOW) return true;
      for (uint id = 0; id < ICON_IDS; id++) {
        var data = new NOTIFYICONDATA { hWnd = h, uID = id };
        data.cbSize = Marshal.SizeOf(data);
        if (Shell_NotifyIcon(NIM_DELETE, ref data)) dropped++;
      }
      return true;
    }, IntPtr.Zero);
    return dropped;
  }
}
'@

if ($Launch) {
  try { [LiverWindowRights]::Launch($env:LIVER_LAUNCH_PROGRAM, $env:LIVER_LAUNCH_ARGS, $env:LIVER_LAUNCH_DIR, [int]$env:LIVER_LAUNCH_WAIT) }
  catch { [Console]::Error.WriteLine($_.Exception.GetBaseException().Message); exit 1 }
  exit 0
}
$pids = [uint32[]]($Ids -split ',')
if ($DropIcons) { [Console]::Out.WriteLine([LiverWindowRights]::DropIcons($pids)) }
else {
  [Console]::Out.WriteLine("shell $([LiverWindowRights]::ShellLevel())")
  foreach ($id in $pids) { [Console]::Out.WriteLine("$id $([LiverWindowRights]::Level($id))") }
}
