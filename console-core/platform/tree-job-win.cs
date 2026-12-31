// Обёртка процесса, который запускает Node на Windows, — для console-core/platform/process-tree.mjs
// (docs/АРХИТЕКТУРА.md, «Снятие дерева процессов»). Сам Node войти в задание Windows (Job Object)
// и создать в нём процесс не может, поэтому между ним и программой стоит эта маленькая программа:
// создаёт задание, запускает программу сразу внутри него и ждёт её выхода. Собирается один раз
// компилятором .NET Framework, который есть в каждой Windows (tree-job-tool.mjs), вместе с
// agent-job-win.cs и process-snapshot-win.cs.
//
//   run <программа> <аргументы…>    задание с именем (LiverAgentJob.NameFor обёртки): остановка
//                                   находит участников по нему и сама решает, кого щадить (службы
//                                   панели, поднятые агентом). Обёртка вышла — участники живут.
//   bound <программа> <аргументы…>  задание без имени, закрывается вместе с обёрткой: вышла или
//                                   снята обёртка — система снимает всех участников.
//   members <номер обёртки>         «JOB <номера>», задания внутри него (LiverAgentJob.NestedJobs) и
//                                   снимок процессов (LiverProcessSnapshot);
//                                   задания нет — «NONE».
//   snapshot                        только снимок процессов.
//   kill <номер обёртки> all        снять всё задание разом (TerminateJobObject);
//   kill <номер обёртки> <номера…>  снять этих участников; не участник — цел. Ответ — «DONE» или «NONE».
//
// Процесс создаётся сразу в задании (PROC_THREAD_ATTRIBUTE_JOB_LIST, Windows 10): мига, когда он
// уже работает, а в задание ещё не вошёл, нет. В режиме run у самой программы есть и второе
// задание, внутреннее: снята обёртка (child.kill, выход родителя) — снята и программа, а то, что
// она запустила, в него не входит. Так же Node держит своих детей без обёртки.
//
// Каналы stdio и IPC, окружение, рабочая папка и командная строка доходят до программы как есть
// (STARTUPINFO с lpReserved2 — там libuv передаёт каналы сверх трёх), код выхода возвращается.
// Свои копии каналов обёртка закрывает сразу: иначе родитель не увидел бы, что программа закрыла свои.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
[assembly: AssemblyTitle("Liver process job")]
[assembly: AssemblyProduct("Liver")]
public static class LiverTreeJob {
  [StructLayout(LayoutKind.Sequential)]
  struct Startup { public int Size; public IntPtr Reserved, Desktop, Title; public int X, Y, XSize, YSize, XChars, YChars, Fill, Flags; public short Show, ExtraSize; public IntPtr Extra, Input, Output, Error; }
  [StructLayout(LayoutKind.Sequential)]
  struct StartupEx { public Startup Info; public IntPtr Attributes; }
  [StructLayout(LayoutKind.Sequential)]
  struct Created { public IntPtr Process, Thread; public int ProcessId, ThreadId; }
  delegate bool ConsoleHandler(uint signal);
  [DllImport("kernel32.dll")] static extern IntPtr GetCommandLineW();
  [DllImport("kernel32.dll")] static extern void GetStartupInfoW(out Startup info);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessW(string program, IntPtr commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, IntPtr directory, ref StartupEx info, out Created created);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(ConsoleHandler handler, bool add);
  [DllImport("kernel32.dll")] static extern bool SetProcessWorkingSetSize(IntPtr process, IntPtr min, IntPtr max);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  const uint ExtendedStartup = 0x80000, Infinite = 0xFFFFFFFF;
  const int UseStdHandles = 0x100, JobList = 0x2000D, StartFailed = 127, BadUsage = 2;
  // Консоль у обёртки и программы одна: Ctrl+C, который программа шлёт своим, обёртку не снимает.
  static readonly ConsoleHandler ignoreSignals = delegate { return true; };

  public static int Main(string[] args) {
    try {
      if (args.Length >= 2 && args[0] == "run") return Run(false);
      if (args.Length >= 2 && args[0] == "bound") return Run(true);
      if (args.Length == 2 && args[0] == "members") { Print(MembersText(int.Parse(args[1]))); return 0; }
      if (args.Length == 1 && args[0] == "snapshot") { Print(LiverProcessSnapshot.Take()); return 0; }
      if (args.Length >= 3 && args[0] == "kill") { Print(Kill(int.Parse(args[1]), args)); return 0; }
    } catch (Exception e) {
      Console.Error.WriteLine("liver process job: " + e.Message);
      return StartFailed;
    }
    return BadUsage;
  }

  static void Print(string text) {
    byte[] bytes = new UTF8Encoding(false).GetBytes(text);
    using (var output = Console.OpenStandardOutput()) output.Write(bytes, 0, bytes.Length);
  }

  static string MembersText(int pid) {
    int[] members = LiverAgentJob.MembersOf(pid);
    return members == null ? "NONE\n" : "JOB " + string.Join(" ", members) + "\n" + LiverAgentJob.NestedJobs(members) + LiverProcessSnapshot.Take();
  }

  static string Kill(int pid, string[] args) {
    IntPtr job = LiverAgentJob.Open(pid);
    if (job == IntPtr.Zero) return "NONE\n";
    try {
      if (args[2] == "all") LiverAgentJob.Terminate(job);
      else for (int i = 2; i < args.Length; i++) LiverAgentJob.TerminateMember(job, int.Parse(args[i]));
    } finally { LiverAgentJob.Release(job); }
    return "DONE\n";
  }

  /** Первое слово командной строки: rest — всё после него, без пробелов в начале. */
  static string Word(string line, out string rest) {
    int start = 0, end;
    if (line.StartsWith("\"")) { start = 1; end = line.IndexOf('"', 1); } else { end = line.IndexOf(' '); }
    if (end < 0) end = line.Length;
    rest = line.Substring(Math.Min(line.Length, end + 1)).TrimStart(' ');
    return line.Substring(start, end - start);
  }

  static int Run(bool bound) {
    // Командная строка программы — остаток своей, знак в знак: кавычки в ней расставил Node.
    string rest, command, ignored;
    Word(Marshal.PtrToStringUni(GetCommandLineW()), out rest);
    Word(rest, out command);
    string program = Word(command, out ignored);

    var startup = new StartupEx();
    GetStartupInfoW(out startup.Info);
    startup.Info.Reserved = IntPtr.Zero;
    // Задание не создалось — программа не запускается: без него её нечем было бы снять. Годится ли
    // обёртка на этой машине, process-tree.mjs проверяет пробным запуском до первой настоящей программы.
    // Дескрипторы заданий держит обёртка до выхода.
    Created created = Start(program, command, startup, bound
      ? new[] { LiverAgentJob.Create(false, LiverAgentJob.KillOnClose | LiverAgentJob.BreakawayOk) }
      : new[] { LiverAgentJob.Create(true, LiverAgentJob.BreakawayOk),
                LiverAgentJob.Create(false, LiverAgentJob.KillOnClose | LiverAgentJob.SilentBreakawayOk | LiverAgentJob.BreakawayOk) });
    SetConsoleCtrlHandler(ignoreSignals, true);
    CloseHandle(created.Thread);
    CloseInherited(startup.Info);
    // Дальше — только ждать: страницы, нужные для запуска, вернуть системе.
    SetProcessWorkingSetSize(GetCurrentProcess(), new IntPtr(-1), new IntPtr(-1));
    WaitForSingleObject(created.Process, Infinite);
    uint code;
    return GetExitCodeProcess(created.Process, out code) ? unchecked((int)code) : StartFailed;
  }

  /** Запустить программу сразу в заданиях jobs (снаружи внутрь). */
  static Created Start(string program, string command, StartupEx startup, IntPtr[] jobs) {
    IntPtr size = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size); // только размер
    IntPtr list = Marshal.AllocHGlobal(size), handles = Marshal.AllocHGlobal(jobs.Length * IntPtr.Size);
    IntPtr line = Marshal.StringToHGlobalUni(command); // CreateProcessW пишет в эту строку
    try {
      Marshal.Copy(jobs, 0, handles, jobs.Length);
      startup.Info.Size = Marshal.SizeOf(typeof(StartupEx));
      startup.Attributes = list;
      Created created;
      if (!InitializeProcThreadAttributeList(list, 1, 0, ref size)
        || !UpdateProcThreadAttribute(list, 0, new IntPtr(JobList), handles, new IntPtr(jobs.Length * IntPtr.Size), IntPtr.Zero, IntPtr.Zero)
        || !CreateProcessW(program, line, IntPtr.Zero, IntPtr.Zero, true, ExtendedStartup, IntPtr.Zero, IntPtr.Zero, ref startup, out created))
        throw new Win32Exception(Marshal.GetLastWin32Error());
      return created;
    } finally {
      Marshal.FreeHGlobal(list);
      Marshal.FreeHGlobal(handles);
      Marshal.FreeHGlobal(line);
    }
  }

  /** Свои копии каналов программы: stdio и те, что libuv кладёт в lpReserved2 (число, флаги по байту, дескрипторы). */
  static void CloseInherited(Startup info) {
    var handles = new List<IntPtr>();
    if ((info.Flags & UseStdHandles) != 0) handles.AddRange(new[] { info.Input, info.Output, info.Error });
    if (info.Extra != IntPtr.Zero && info.ExtraSize > 4) {
      int count = Marshal.ReadInt32(info.Extra);
      if (count > 0 && 4 + count * (1 + IntPtr.Size) <= info.ExtraSize)
        for (int i = 0; i < count; i++) handles.Add(Marshal.ReadIntPtr(info.Extra, 4 + count + i * IntPtr.Size));
    }
    for (int i = 0; i < handles.Count; i++) {
      long value = handles[i].ToInt64();
      if (value != 0 && value != -1 && value != -2 && handles.IndexOf(handles[i]) == i) CloseHandle(handles[i]);
    }
  }
}
