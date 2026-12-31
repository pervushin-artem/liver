// Задание Windows (Job Object) агента для panel/agent-job.ps1 (docs/АРХИТЕКТУРА.md, «Процессы
// агента и их уборка»). Лаунчер входит в задание сам; каждый его потомок входит в него при
// запуске и остаётся в нём, когда родитель вышел, — по заданию находятся и «сироты».
//
// KILL_ON_JOB_CLOSE нарочно нет: в задание попадают и службы панели, которые агент перезапустил
// из своей сессии (супервизор, веб-сервер), и система сняла бы их вместе с ним, когда лаунчер
// убит (закрыли вкладку, сбой). Уборка — штатным выходом лаунчера (agent-reap.mjs), она службы
// панели щадит. BREAKAWAY_OK — программа, которая сама просит выйти из задания
// (CREATE_BREAKAWAY_FROM_JOB), запускается, а не падает с отказом доступа.
//
// Имя задания — по номеру и времени запуска лаунчера (NameFor): супервизор, знающий процесс
// агента, открывает его задание (MembersOf) и снимает ровно его участников — по принадлежности,
// а не по угаданному по номерам родителей дереву (номер родителя сироты Windows не меняет, и обход
// по нему однажды снял чужой Discord). Время запуска в имени — от переиспользованного номера:
// у другого процесса с тем же номером другое время, его задание не откроется.
//
// Те же имя и функции — у обёртки процессов, которые запускает Node (tree-job-win.cs).
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class LiverAgentJob {
  [StructLayout(LayoutKind.Sequential)]
  struct BasicLimit { public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)]
  struct IoCounters { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
  [StructLayout(LayoutKind.Sequential)]
  struct ExtendedLimit { public BasicLimit Basic; public IoCounters Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimit info, uint length);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length, out uint returned);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr OpenJobObjectW(uint access, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll")] static extern int GetCurrentProcessId();
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
  const int ExtendedLimitInformation = 9, BasicProcessIdList = 3;
  const uint JobQuery = 0x4, JobTerminate = 0x8, ProcessTerminate = 0x1, QueryLimited = 0x1000;
  /** Флаги задания: выйти можно по своей просьбе; дети не входят; закрыт последний дескриптор — участники сняты. */
  public const uint BreakawayOk = 0x800, SilentBreakawayOk = 0x1000, KillOnClose = 0x2000;

  /** Имя задания лаунчера с этим номером: время запуска отличает его от процесса, получившего номер позже. Нет процесса — null. */
  public static string NameFor(int pid) {
    IntPtr h = OpenProcess(QueryLimited, false, pid);
    if (h == IntPtr.Zero) return null;
    try {
      long created, exited, kernel, user;
      if (!GetProcessTimes(h, out created, out exited, out kernel, out user) || created <= 0) return null;
      return "Local\\LiverAgentJob." + pid + "." + created;
    } finally { CloseHandle(h); }
  }

  /** Участники задания лаунчера pid; задания нет (лаунчер без него, старая Windows, вышел) — null. */
  public static int[] MembersOf(int pid) {
    IntPtr job = Open(pid);
    if (job == IntPtr.Zero) return null;
    try { return Members(job); } finally { CloseHandle(job); }
  }

  /** Задание процесса pid: спросить участников и снять их; нет задания — ноль. */
  public static IntPtr Open(int pid) {
    string name = NameFor(pid);
    return name == null ? IntPtr.Zero : OpenJobObjectW(JobQuery | JobTerminate, false, name);
  }

  /** Снять всех участников разом — это делает ядро, номера процессов не нужны. */
  public static void Terminate(IntPtr job) {
    if (!TerminateJobObject(job, 1)) throw new Win32Exception(Marshal.GetLastWin32Error());
  }

  /** Снять процесс pid, только если он участник: проверка и снятие — по одному дескриптору, чужой с этим номером цел. */
  public static bool TerminateMember(IntPtr job, int pid) {
    IntPtr h = OpenProcess(ProcessTerminate | QueryLimited, false, pid);
    if (h == IntPtr.Zero) return false;
    try {
      bool member;
      return IsProcessInJob(h, job, out member) && member && TerminateProcess(h, 1);
    } finally { CloseHandle(h); }
  }

  static void SetFlags(IntPtr job, uint flags) {
    var info = new ExtendedLimit();
    info.Basic.LimitFlags = flags;
    if (!SetInformationJobObject(job, ExtendedLimitInformation, ref info, (uint)Marshal.SizeOf(typeof(ExtendedLimit)))) throw new Win32Exception(Marshal.GetLastWin32Error());
  }

  /** Задания, которые держат сами участники (лаунчер другого агента, обёртка): строка «NESTED владелец участники…» на каждое. */
  public static string NestedJobs(int[] members) {
    var text = new StringBuilder();
    foreach (int pid in members) {
      int[] nested = MembersOf(pid);
      if (nested != null) text.Append("NESTED ").Append(pid).Append(' ').Append(string.Join(" ", nested)).Append('\n');
    }
    return text.ToString();
  }

  /** Новое пустое задание: named — с именем этого процесса (NameFor), иначе безымянное. */
  public static IntPtr Create(bool named, uint flags) {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, named ? NameFor(GetCurrentProcessId()) : null);
    if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    try { SetFlags(job, flags); return job; } catch { CloseHandle(job); throw; }
  }

  /** Новое задание лаунчера (имя — NameFor), лаунчер — в нём. Дескриптор держит лаунчер до выхода. */
  public static IntPtr Enter() {
    IntPtr job = Create(true, BreakawayOk);
    try {
      if (!AssignProcessToJobObject(job, GetCurrentProcess())) throw new Win32Exception(Marshal.GetLastWin32Error());
      return job;
    } catch { CloseHandle(job); throw; }
  }

  /** Номера процессов задания (лаунчер — среди них). */
  public static int[] Members(IntPtr job) {
    for (int capacity = 256; capacity <= 65536; capacity *= 4) {
      int size = 8 + capacity * IntPtr.Size;
      IntPtr buffer = Marshal.AllocHGlobal(size);
      try {
        uint returned;
        if (!QueryInformationJobObject(job, BasicProcessIdList, buffer, (uint)size, out returned)) {
          int error = Marshal.GetLastWin32Error();
          if (error == 234) continue; // ERROR_MORE_DATA — больше места
          throw new Win32Exception(error);
        }
        int count = Marshal.ReadInt32(buffer, 4);
        var ids = new int[count];
        for (int i = 0; i < count; i++) ids[i] = (int)Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt64();
        return ids;
      } finally { Marshal.FreeHGlobal(buffer); }
    }
    throw new InvalidOperationException("job: too many processes");
  }

  /** Закрыть дескриптор задания; оставшиеся участники (службы панели) живут дальше. */
  public static void Release(IntPtr job) {
    if (job != IntPtr.Zero) CloseHandle(job);
  }
}
