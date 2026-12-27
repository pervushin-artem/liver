# Будильник агента: дописывает строку в консоль живой сессии и жмёт Enter.
#
# Почему именно так. Telegram-плагин точки локального ввода не имеет: он сам
# опрашивает getUpdates, и подделать входящее сообщение через Bot API нельзя.
# Единственный настоящий вход у сессии — буфер ввода её консоли. Работает и для
# вкладок Windows Terminal: у псевдоконсоли (ConPTY) буфер ввода тот же самый.
#
# Скрипт ОБЯЗАН запускаться отдельным процессом, а не внутри панели: чтобы
# присоединиться к чужой консоли, нужно сперва отсоединиться от своей
# (FreeConsole), а панель после этого потеряет собственный экран.
param(
    [Parameter(Mandatory = $true)][int]$ProcessId,
    [Parameter(Mandatory = $true)][string]$MessagePath,
    [string]$LogPath
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $MessagePath)) { throw "нет файла сообщения: $MessagePath" }
# Сообщение берём из файла, а не из аргумента командной строки: аргументы
# powershell.exe идут через ANSI-кодировку системы и кириллицу калечат.
$raw = [IO.File]::ReadAllText($MessagePath, [Text.Encoding]::UTF8)
# Файл — разовый, свой на каждый ввод (Send-AgentPrompt в launch-all.ps1): прочитан — удаляется,
# иначе каталог агента копил бы их. Не удалился (занят антивирусом) — ввод всё равно идёт.
try { [IO.File]::Delete($MessagePath) } catch { }
# Строка для консоли — как consoleLine в console-core/platform/consoles.mjs: текст бывает
# чужим (задание таймера пишет агент), а консоль — клавиатура. Управляющие знаки (C0, C1,
# DEL, разделители строк Unicode; одиночный CR — это Enter) — пробел, одна строка, и чужой
# текст не начинает строку: «!» — команда оболочки мимо разрешений, «/» — команда Claude
# Code, «#» — запись в память.
$message = [regex]::Replace($raw, '[\x00-\x1F\x7F-\x9F\u2028\u2029]+', ' ')
$message = ([regex]::Replace($message, '\s+', ' ')).Trim()
if ($message -match '^[!/#&@\\]') { $message = 'Панель: ' + $message }
if ($message -eq '') { throw "файл сообщения пуст: $MessagePath" }

Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class AgentConsoleInjector
{
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AttachConsole(uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sec, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool WriteConsoleInputW(IntPtr handle, INPUT_RECORD[] buffer, uint length, out uint written);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint GetConsoleCP();

    // CharSet.Unicode обязателен. По умолчанию у StructLayout стоит CharSet.Ansi,
    // и тогда char UnicodeChar маршалится в ОДИН байт кодовой страницы системы:
    // кириллица превращается в cp1251-байт и приезжает агенту как «Àâòî…».
    // Проверено исполнением 2026-08-07 — латиница проходила, русский нет.
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct KEY_EVENT_RECORD
    {
        [MarshalAs(UnmanagedType.Bool)] public bool bKeyDown;
        public ushort wRepeatCount;
        public ushort wVirtualKeyCode;
        public ushort wVirtualScanCode;
        public char UnicodeChar;
        public uint dwControlKeyState;
    }

    [StructLayout(LayoutKind.Explicit, CharSet = CharSet.Unicode)]
    struct INPUT_RECORD
    {
        [FieldOffset(0)] public ushort EventType;
        [FieldOffset(4)] public KEY_EVENT_RECORD KeyEvent;
    }

    const ushort KEY_EVENT = 1;
    const uint LEFT_CTRL_PRESSED = 0x0008;
    const uint GENERIC_READ = 0x80000000;
    const uint GENERIC_WRITE = 0x40000000;
    const uint FILE_SHARE_READ = 1;
    const uint FILE_SHARE_WRITE = 2;
    const uint OPEN_EXISTING = 3;

    static INPUT_RECORD[] Pair(char c, ushort vk, ushort scan)
    {
        return Pair(c, vk, scan, 0);
    }

    static INPUT_RECORD[] Pair(char c, ushort vk, ushort scan, uint controlKeyState)
    {
        INPUT_RECORD[] pair = new INPUT_RECORD[2];
        for (int i = 0; i < 2; i++)
        {
            pair[i].EventType = KEY_EVENT;
            pair[i].KeyEvent.bKeyDown = (i == 0);
            pair[i].KeyEvent.wRepeatCount = 1;
            pair[i].KeyEvent.wVirtualKeyCode = vk;
            pair[i].KeyEvent.wVirtualScanCode = scan;
            pair[i].KeyEvent.UnicodeChar = c;
            pair[i].KeyEvent.dwControlKeyState = controlKeyState;
        }
        return pair;
    }

    static void Write(IntPtr handle, INPUT_RECORD[] records)
    {
        uint written;
        if (!WriteConsoleInputW(handle, records, (uint)records.Length, out written))
            throw new InvalidOperationException("WriteConsoleInput failed, win32=" + Marshal.GetLastWin32Error());
        if (written != records.Length)
            throw new InvalidOperationException("WriteConsoleInput partial: " + written + " of " + records.Length);
    }

    // Возвращает описание исхода. Исключение = будильник не сработал.
    public static string Send(int processId, string text, int enterDelayMs)
    {
        FreeConsole();
        if (!AttachConsole((uint)processId))
            throw new InvalidOperationException("AttachConsole failed, win32=" + Marshal.GetLastWin32Error());

        IntPtr handle = IntPtr.Zero;
        uint previousCodePage = 0;
        try
        {
            // Кодовую страницу консоли агента НЕ трогаем — она уже UTF-8, и порча
            // кириллицы была не в ней (см. CharSet выше). Читаем только для лога:
            // если однажды приедет не 65001, это будет видно сразу.
            previousCodePage = GetConsoleCP();

            handle = CreateFileW("CONIN$", GENERIC_READ | GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
            if (handle == IntPtr.Zero || handle.ToInt64() == -1)
                throw new InvalidOperationException("CreateFile CONIN$ failed, win32=" + Marshal.GetLastWin32Error());

            // Страховка от чужого черновика в поле ввода: Enter не должен
            // отправить вместе с будильником недописанную команду оператора.
            // Ctrl+U — «стереть строку»: ничего не отправляет и не прерывает
            // текущий ход, в отличие от Escape, который прервал бы работу.
            // Проверка 2026-08-07 на живой сессии: инъекция и без него отправила
            // ровно свой текст, черновик остался нетронутым — но полагаться на
            // это как на гарантию нельзя, поэтому строку всё равно чистим.
            Write(handle, Pair('\u0015', 0x55, 0x16, LEFT_CTRL_PRESSED));
            Thread.Sleep(120);

            // Текст порциями: одна огромная запись буфера ввода может не влезть.
            const int chunk = 64;
            for (int start = 0; start < text.Length; start += chunk)
            {
                int size = Math.Min(chunk, text.Length - start);
                INPUT_RECORD[] records = new INPUT_RECORD[size * 2];
                for (int i = 0; i < size; i++)
                {
                    INPUT_RECORD[] pair = Pair(text[start + i], 0, 0);
                    records[i * 2] = pair[0];
                    records[i * 2 + 1] = pair[1];
                }
                Write(handle, records);
                Thread.Sleep(15);
            }

            // Пауза перед Enter: TUI агента успевает вставить текст в поле ввода,
            // иначе Enter приходит раньше отрисовки и отправляет пустую строку.
            Thread.Sleep(enterDelayMs);
            Write(handle, Pair('\r', 0x0D, 0x1C));
            return "ok: " + text.Length + " chars + Enter -> pid " + processId
                + " (input codepage was " + previousCodePage + ")";
        }
        finally
        {
            if (handle != IntPtr.Zero && handle.ToInt64() != -1) CloseHandle(handle);
            FreeConsole();
        }
    }
}
'@

$result = ''
$failure = ''
try {
    $result = [AgentConsoleInjector]::Send($ProcessId, $message, 700)
}
catch {
    $failure = $_.Exception.Message
}

if ($LogPath) {
    $stamp = (Get-Date).ToString('s')
    $line = if ($failure) { "[$stamp] pid=$ProcessId FAIL $failure" } else { "[$stamp] pid=$ProcessId $result" }
    # Пишем через .NET: собственной консоли у процесса уже нет.
    [IO.File]::AppendAllText($LogPath, $line + [Environment]::NewLine, [Text.Encoding]::UTF8)
}
if ($failure) { exit 1 }
exit 0
