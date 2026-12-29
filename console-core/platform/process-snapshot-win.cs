// Снимок процессов Windows для console-core/platform/process-memory.mjs: все процессы разом
// (CreateToolhelp32Snapshot) — номер, родитель, имя; каждому — время старта, приватный
// рабочий набор (PROCESS_MEMORY_COUNTERS_EX2.PrivateWorkingSetSize, как столбец «Память»
// Диспетчера задач) и командная строка. Без WMI: Win32_Process и счётчики процессов стоили
// ~0,3 с процессора на снимок (служба WmiPrvSE), этот путь — ~0,015 с (замер 29.12.2026).
// Приватного набора система не отдаёт (Windows до 10 1809) — полный рабочий набор, метрика workingSet.
// Строка: pid TAB ppid TAB старт(мс UTC) TAB байты TAB имя TAB команда; последняя — «END метрика».
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class LiverProcessSnapshot {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Entry { public uint Size, Usage, ProcessId; public IntPtr HeapId; public uint ModuleId, Threads, ParentId; public int Priority; public uint Flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string ExeFile; }
  [StructLayout(LayoutKind.Sequential)]
  struct Counters { public uint Size, PageFaults; public UIntPtr PeakWorkingSet, WorkingSet, PeakPagedPool, PagedPool, PeakNonPagedPool, NonPagedPool, Pagefile, PeakPagefile, Private, PrivateWorkingSet; public ulong SharedCommit; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snap, ref Entry e);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snap, ref Entry e);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
  [DllImport("psapi.dll")] static extern bool GetProcessMemoryInfo(IntPtr h, ref Counters c, uint size);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, IntPtr buffer, int length, out int needed);
  static string CommandLine(IntPtr h) {
    int needed;
    NtQueryInformationProcess(h, 60, IntPtr.Zero, 0, out needed);
    if (needed <= 0 || needed > 1 << 20) return "";
    IntPtr buf = Marshal.AllocHGlobal(needed);
    try {
      if (NtQueryInformationProcess(h, 60, buf, needed, out needed) != 0) return "";
      int len = (ushort)Marshal.ReadInt16(buf); // UNICODE_STRING.Length — без знака
      IntPtr text = Marshal.ReadIntPtr(buf, IntPtr.Size);
      return len > 0 ? Marshal.PtrToStringUni(text, len / 2) : "";
    } finally { Marshal.FreeHGlobal(buf); }
  }
  static string Clean(string s) { return (s ?? "").Replace('\t', ' ').Replace('\r', ' ').Replace('\n', ' '); }
  public static string Take() {
    var sb = new StringBuilder();
    IntPtr snap = CreateToolhelp32Snapshot(2, 0);
    if (snap == new IntPtr(-1)) throw new Exception("CreateToolhelp32Snapshot " + Marshal.GetLastWin32Error());
    bool privateSeen = false;
    try {
      var e = new Entry(); e.Size = (uint)Marshal.SizeOf(typeof(Entry));
      for (bool ok = Process32FirstW(snap, ref e); ok; ok = Process32NextW(snap, ref e)) {
        if (e.ProcessId == 0) continue;
        string created = "", bytes = "", command = "";
        // Доступ PROCESS_QUERY_LIMITED_INFORMATION: процессы своего пользователя открываются, чужие
        // и защищённые — нет, у них пусто время, память и команда.
        IntPtr h = OpenProcess(0x1000, false, e.ProcessId);
        if (h != IntPtr.Zero) {
          try {
            long c, x, k, u;
            if (GetProcessTimes(h, out c, out x, out k, out u) && c > 0) created = ((c - 116444736000000000L) / 10000).ToString();
            var m = new Counters(); m.Size = (uint)Marshal.SizeOf(typeof(Counters));
            bool got = GetProcessMemoryInfo(h, ref m, m.Size);
            // Система старше EX2 отвергает размер — просим прежнюю часть, без приватного набора.
            if (!got) { m = new Counters(); m.Size = (uint)Marshal.OffsetOf(typeof(Counters), "PrivateWorkingSet"); got = GetProcessMemoryInfo(h, ref m, m.Size); }
            if (got) {
              ulong p = m.PrivateWorkingSet.ToUInt64();
              if (p > 0) privateSeen = true;
              bytes = (p > 0 ? p : m.WorkingSet.ToUInt64()).ToString();
            }
            command = CommandLine(h);
          } finally { CloseHandle(h); }
        }
        sb.Append(e.ProcessId).Append('\t').Append(e.ParentId).Append('\t').Append(created).Append('\t').Append(bytes).Append('\t').Append(Clean(e.ExeFile)).Append('\t').Append(Clean(command)).Append('\n');
      }
    } finally { CloseHandle(snap); }
    sb.Append("END ").Append(privateSeen ? "private" : "workingSet").Append('\n');
    return sb.ToString();
  }
}
