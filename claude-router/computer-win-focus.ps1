# Управление компьютером на Windows: окно в фокусе, уровни целостности (UIPI) и вывод окна вперёд.
# Часть помощника computer-win.ps1 (он подключает этот файл точкой); команды foreground, target,
# raise. Здесь только факты и само переключение — решает computer-uipi.mjs (focusPlan, focusMoved).
#
# Ввод агента (SendInput, SetCursorPos) Windows не пропускает к окну с уровнем целостности выше
# нашего («Диспетчер задач», программа «от имени администратора») — и не всегда говорит об этом
# ошибкой. Пока такое окно в фокусе, агент может вывести вперёд другое окно своего уровня:
# SetForegroundWindow, а если Windows не дала — SwitchToThisWindow. С окном администратора помощник
# ничего не делает — не шлёт ему ни ввода, ни сообщений; повышать права (UAC, uiAccess) владелец не
# разрешил. Не подходят: AttachThreadInput к потоку окна администратора (UIPI не даёт присоединиться
# к процессу выше нашего, и это обход защиты), SPI_SETFOREGROUNDLOCKTIMEOUT (меняет настройку
# пользователя и работает, только если переключать уже можно), AllowSetForegroundWindow (разрешение
# даёт тот, кто сам в фокусе, — окно администратора).

Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

// Окно: Id — номер (HWND, как в списке computer_windows), Level — уровень целостности его
// процесса (-1 — не узнать), Denied — Windows не дала открыть процесс или его токен (так бывает у
// процессов с правами выше наших), Own — окно самого помощника (плашка, свечение, курсор).
// Owner — окно-владелец верхнего уровня (у диалога — его главное окно, у обычного окна — оно само).
public class LiverForeground { public string Id; public string Owner; public string Title; public string App; public int Pid; public int Level; public bool Denied; public bool Own; }

public static class LiverFocus {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool IsHungAppWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern void SwitchToThisWindow(IntPtr h, bool altTab);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr info, int len, out int needed);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthority(IntPtr sid, uint n);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr process, int flags, System.Text.StringBuilder name, ref int size);
  const int ERROR_ACCESS_DENIED = 5;
  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000, TOKEN_QUERY = 0x0008;
  const int TOKEN_INTEGRITY_LEVEL = 25;
  const uint GA_ROOT = 2, GA_ROOTOWNER = 3;
  const int SW_RESTORE = 9;

  // Уровень — последний RID метки токена: 0x2000 обычный, 0x3000 администратор, 0x4000 система.
  static int TokenLevel(IntPtr process, out bool denied) {
    denied = false;
    IntPtr token;
    if (!OpenProcessToken(process, TOKEN_QUERY, out token)) { denied = Marshal.GetLastWin32Error() == ERROR_ACCESS_DENIED; return -1; }
    try {
      int needed;
      GetTokenInformation(token, TOKEN_INTEGRITY_LEVEL, IntPtr.Zero, 0, out needed);
      if (needed <= 0) return -1;
      IntPtr buf = Marshal.AllocHGlobal(needed);
      try {
        if (!GetTokenInformation(token, TOKEN_INTEGRITY_LEVEL, buf, needed, out needed)) return -1;
        IntPtr sid = Marshal.ReadIntPtr(buf); // TOKEN_MANDATORY_LABEL.Label.Sid
        int count = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
        if (count < 1) return -1;
        return Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(count - 1)));
      } finally { Marshal.FreeHGlobal(buf); }
    } finally { CloseHandle(token); }
  }

  // Свой уровень за жизнь процесса не меняется — читается один раз.
  static int selfLevel = int.MinValue;
  public static int SelfLevel() {
    if (selfLevel == int.MinValue) { bool denied; selfLevel = TokenLevel(GetCurrentProcess(), out denied); }
    return selfLevel;
  }

  static string ImageName(IntPtr process) {
    var sb = new System.Text.StringBuilder(1024);
    int size = sb.Capacity;
    if (!QueryFullProcessImageName(process, 0, sb, ref size)) return "";
    return System.IO.Path.GetFileNameWithoutExtension(sb.ToString(0, size));
  }

  static readonly uint ownPid = (uint)Process.GetCurrentProcess().Id;
  // Факты об окне верхнего уровня: заголовок, программа, уровень целостности её процесса.
  static LiverForeground Describe(IntPtr h) {
    uint pid; GetWindowThreadProcessId(h, out pid);
    var sb = new System.Text.StringBuilder(512);
    GetWindowText(h, sb, sb.Capacity);
    IntPtr owner = GetAncestor(h, GA_ROOTOWNER);
    var f = new LiverForeground { Id = h.ToInt64().ToString(), Owner = (owner == IntPtr.Zero ? h : owner).ToInt64().ToString(), Title = sb.ToString(), App = "", Pid = (int)pid, Level = -1, Own = pid == ownPid };
    if (pid == 0) return f;
    IntPtr p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (p == IntPtr.Zero) {
      f.Denied = Marshal.GetLastWin32Error() == ERROR_ACCESS_DENIED;
      // Процесс не открыть — имя по списку процессов (редкий случай, дороже).
      try { using (var proc = Process.GetProcessById((int)pid)) f.App = proc.ProcessName; } catch { /* процесс уже вышел — без имени */ }
      return f;
    }
    try {
      // Имя — по уже открытому процессу: без снимка всех процессов на каждый ввод.
      f.App = ImageName(p);
      bool denied; f.Level = TokenLevel(p, out denied); f.Denied = denied;
    } finally { CloseHandle(p); }
    return f;
  }

  // Окно в фокусе или null (фокуса нет: переключение окон, рабочий стол).
  public static LiverForeground Foreground() {
    IntPtr h = GetForegroundWindow();
    return h == IntPtr.Zero ? null : Describe(h);
  }

  // Окно верхнего уровня под точкой (физические пиксели) или null. Плашку, свечение и курсор
  // помощника WindowFromPoint пропускает: они прозрачны для мыши.
  public static LiverForeground WindowAt(int x, int y) {
    POINT p; p.X = x; p.Y = y;
    IntPtr h = WindowFromPoint(p);
    if (h == IntPtr.Zero) return null;
    IntPtr root = GetAncestor(h, GA_ROOT);
    return Describe(root == IntPtr.Zero ? h : root);
  }

  static IntPtr Handle(string id) {
    long v;
    if (!long.TryParse(id, out v) || v == 0) return IntPtr.Zero;
    IntPtr h = new IntPtr(v);
    return IsWindow(h) && IsWindowVisible(h) && GetAncestor(h, GA_ROOT) == h ? h : IntPtr.Zero;
  }

  // Окно по номеру из computer_windows: только живое видимое окно верхнего уровня, иначе null.
  public static LiverForeground WindowById(string id) {
    IntPtr h = Handle(id);
    return h == IntPtr.Zero ? null : Describe(h);
  }

  static bool WaitForeground(IntPtr h, int ms) {
    for (int waited = 0; ; waited += 50) {
      if (GetForegroundWindow() == h) return true;
      if (waited >= ms) return false;
      Thread.Sleep(50);
    }
  }

  // Вывести окно вперёд: SetForegroundWindow, не вышло — SwitchToThisWindow (как Alt+Tab). Windows
  // пускает, если владелец давно не трогал мышь и клавиатуру (срок блокировки фокуса, по умолчанию
  // 200 с) или последний ввод был наш; иначе только мигает кнопкой на панели задач. true — окно
  // в фокусе; проверяет ещё и computer.mjs новым foreground. Решает computer.mjs (focusPlan); здесь
  // страховка на случай, если окно сменилось между target и raise: окно выше нашего уровня, с
  // непрочитанным уровнем, своё или зависшее не трогаем. Свернутое разворачивается без ожидания
  // (ShowWindowAsync): зависшая программа не держит помощника.
  public static bool Raise(string id) {
    IntPtr h = Handle(id);
    if (h == IntPtr.Zero || IsHungAppWindow(h)) return false;
    LiverForeground w = Describe(h);
    int own = SelfLevel() >= 0 ? SelfLevel() : 0x2000;
    if (w.Own || w.Denied || w.Level < 0 || w.Level > own) return false;
    if (IsIconic(h)) ShowWindowAsync(h, SW_RESTORE);
    if (SetForegroundWindow(h) && WaitForeground(h, 300)) return true;
    SwitchToThisWindow(h, true);
    return WaitForeground(h, 500);
  }
}
'@

function ConvertTo-FocusFacts($f) {
  if (-not $f) { return $null }
  return @{ id = $f.Id; owner = $f.Owner; title = $f.Title; app = $f.App; pid = $f.Pid; level = $f.Level; denied = $f.Denied; own = $f.Own }
}

# foreground — окно в фокусе и уровни (ничего не нажимает); target — окно под точкой (x, y) или по
# номеру (window); raise — вывести окно вперёд (только по решению computer.mjs, ввода не шлёт).
function Invoke-FocusOp($cmd) {
  switch ($cmd.op) {
    'foreground' { return @{ self = [LiverFocus]::SelfLevel(); fg = (ConvertTo-FocusFacts ([LiverFocus]::Foreground())) } }
    'target' {
      if ($null -ne $cmd.window) { $w = [LiverFocus]::WindowById([string]$cmd.window) } else { $w = [LiverFocus]::WindowAt([int]$cmd.x, [int]$cmd.y) }
      return @{ self = [LiverFocus]::SelfLevel(); target = (ConvertTo-FocusFacts $w) }
    }
    'raise' { return @{ moved = [LiverFocus]::Raise([string]$cmd.window) } }
  }
}
