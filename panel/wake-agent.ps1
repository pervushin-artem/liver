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
#
# Один ввод в консоль за раз. Будильник стартует без ожидания, а вводов в одном тике
# бывает несколько (задание расписания, событие таймера, пробуждение): два процесса,
# печатающие в один буфер ввода разом, перемешали бы буквы, и Ctrl+U второго стёр бы
# недопечатанное первым. Поэтому — именованный мьютекс на консоль агента (номер её
# процесса), как замок экземпляра лаунчера (agent-instance.ps1): второй ждёт, пока первый
# допечатает и нажмёт Enter, и печатает своё целиком. Не дождался — ввода нет, причина в
# журнале будильника и код выхода 1. Убитый держатель замок не держит: ядро отдаёт
# брошенный мьютекс.
#
# Квитанция (-ReceiptPath). Будильник не знает, что за текст он печатает, и не решает, что с
# ним будет при неудаче: текст держит супервизор (panel/console-input.ps1) и повторяет, пока не
# получит квитанцию. Квитанция пишется ТОЛЬКО после Enter; файл ввода читается уже под замком
# консоли. Поэтому второй будильник того же ввода (панель перезапустилась, пока первый ждал
# замка) видит квитанцию первого и не печатает текст второй раз.
#
# Службе Node (console-core/platform/consoles-win.mjs) будильник говорит в перенаправленный вывод,
# докуда дошёл: typing — начал печатать, failed — строка не ушла. Снятый посреди печати промолчит, и
# служба не повторит ввод, который мог состояться. С -Ask он, дождавшись замка, пишет ready и ждёт от
# службы строку: go — агент всё ещё простаивает, печатать; иное или молчание — не печатать.
param(
    [Parameter(Mandatory = $true)][int]$ProcessId,
    [Parameter(Mandatory = $true)][string]$MessagePath,
    [string]$LogPath,
    [string]$ReceiptPath,
    [int]$LockWaitSeconds = 30,
    # Время запуска процесса агента, мс эпохи: номер мог достаться другому процессу. 0 — не сверять.
    [long]$StartedAt = 0,
    # Позже этого момента (UTC, ISO 8601) не печатать: у события таймера кончился захват ввода
    # (console-core/timers.mjs claimConsole), и его уже может доставить слушатель сессии.
    [string]$NotAfter,
    [switch]$Ask
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'agent-instance.ps1')   # Enter-NamedMutex

function Get-ConsoleInputMutexName([int]$TargetProcessId) { return ('Local\AgentConsole-Console-Input-{0}' -f $TargetProcessId) }

function Write-WakeLog([string]$Line) {
    if (-not $LogPath) { return }
    Limit-LogFile $LogPath
    $stamp = (Get-Date).ToString('s')
    # Пишем через .NET: собственной консоли у процесса уже нет. Журнал общий у всех
    # будильников: занятый соседом файл не делает отправленный ввод неудачным.
    try { [IO.File]::AppendAllText($LogPath, "[$stamp] pid=$ProcessId $Line" + [Environment]::NewLine, [Text.Encoding]::UTF8) } catch { <# журнал занят соседом — ввод от этого не хуже #> }
}

# Только в перенаправленный вывод: своей консоли у будильника после ввода уже нет.
function Write-WakeStep([string]$Step) {
    if (-not [Console]::IsOutputRedirected) { return }
    try { [Console]::Out.WriteLine($Step) } catch { <# читатель ушёл — ввод от этого не хуже #> }
}

# Ответ службы на ready; $true — печатать. Ждём недолго и не дольше срока ввода: замок консоли у нас, а
# служба после срока ждёт только саму печать (beforeDeadline в console-core/console-line.mjs).
function Read-WakeAnswer {
    Write-WakeStep 'ready'
    $reader = New-Object IO.StreamReader ([Console]::OpenStandardInput())
    $line = $reader.ReadLineAsync()
    $wait = 10000   # READY_MS в console-line.mjs
    if ($NotAfter) { $wait = [int][Math]::Max(0, [Math]::Min($wait, ((Get-WakeDeadline $NotAfter) - (Get-Date).ToUniversalTime()).TotalMilliseconds)) }
    return ($line.Wait($wait) -and [string]$line.Result -eq 'go')
}

# Сборка C# — до замка консоли: замок держится только на время печати, без паузы на
# компиляцию.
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

# Строка для консоли — как consoleLine в console-core/console-line.mjs: текст бывает
# чужим (задание таймера пишет агент), а консоль — клавиатура. Управляющие знаки (C0, C1,
# DEL, разделители строк Unicode; одиночный CR — это Enter) — пробел, одна строка, и чужой
# текст не начинает строку: «!» — команда оболочки мимо разрешений, «/» — команда Claude
# Code, «#» — запись в память.
function ConvertTo-ConsoleLine([string]$raw) {
    $message = [regex]::Replace($raw, '[\x00-\x1F\x7F-\x9F\u2028\u2029]+', ' ')
    $message = ([regex]::Replace($message, '\s+', ' ')).Trim()
    if ($message -match '^[!/#&@\\]') { $message = 'Панель: ' + $message }
    return $message
}

# Файл ввода — разовый (Start-ConsoleInputAttempt в panel/console-input.ps1): после попытки он
# удаляется в любом случае, текст для повтора держит супервизор. Не удалился (занят
# антивирусом) — не беда: следующая попытка перепишет его, а старые убирает супервизор.
function Remove-MessageFile {
    try { [IO.File]::Delete($MessagePath) } catch { Write-WakeLog ("note: input file not removed: " + $_.Exception.Message) }
}

# Срок -NotAfter (UTC). Непонятный — давно прошёл: печатать без захвата нельзя.
function Get-WakeDeadline([string]$Deadline) {
    $limit = [DateTime]::MinValue
    $styles = [Globalization.DateTimeStyles]::AdjustToUniversal -bor [Globalization.DateTimeStyles]::AssumeUniversal
    if (-not [DateTime]::TryParse($Deadline, [Globalization.CultureInfo]::InvariantCulture, $styles, [ref]$limit)) { return [DateTime]::MinValue }
    return $limit
}
function Test-WakeTooLate([string]$Deadline) { return ((Get-Date).ToUniversalTime() -gt (Get-WakeDeadline $Deadline)) }

# Тот ли это процесс: 2 с — на разную точность времени запуска в снимках процессов.
function Test-WakeTarget([int]$TargetProcessId, [long]$ExpectedStart) {
    try { $started = ([DateTimeOffset](Get-Process -Id $TargetProcessId -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds() }
    catch { return $false }
    return ([Math]::Abs($started - $ExpectedStart) -le 2000)
}

$waitClock = [Diagnostics.Stopwatch]::StartNew()
$lockName = Get-ConsoleInputMutexName $ProcessId
$lock = Enter-NamedMutex $lockName 0
if (-not $lock) {
    # Запись — до ожидания: по журналу видно, кто кого ждал (и тест знает, что будильник ждёт).
    Write-WakeLog 'wait: another input is typing into this console'
    $lock = Enter-NamedMutex $lockName ([Math]::Min([Math]::Max(0, $LockWaitSeconds), 3600) * 1000)
}
$waited = $waitClock.ElapsedMilliseconds
if (-not $lock) {
    # Ввода нет — и текст не потерян: файл на месте, квитанции нет, супервизор повторит.
    Write-WakeLog ("FAIL console busy: another input was still typing after {0} s, nothing sent" -f $LockWaitSeconds)
    exit 1
}
$result = ''
$failure = ''
try {
    if ($ReceiptPath -and (Test-Path -LiteralPath $ReceiptPath)) {
        # Этот ввод уже напечатал другой будильник, пока этот ждал замка.
        $result = 'ok: already typed by another wake (receipt present), nothing sent'
        Remove-MessageFile
    }
    elseif ($NotAfter -and (Test-WakeTooLate $NotAfter)) { $failure = "too late: the claim on these events ended at $NotAfter, nothing sent"; Remove-MessageFile }
    elseif ($StartedAt -gt 0 -and -not (Test-WakeTarget $ProcessId $StartedAt)) { $failure = 'the agent process is gone or its number belongs to another process, nothing sent'; Remove-MessageFile }
    elseif (-not (Test-Path -LiteralPath $MessagePath)) { $failure = "no input file: $MessagePath" }
    else {
        # Сообщение берём из файла, а не из аргумента командной строки: аргументы
        # powershell.exe идут через ANSI-кодировку системы и кириллицу калечат.
        $message = ''
        try { $message = ConvertTo-ConsoleLine ([IO.File]::ReadAllText($MessagePath, [Text.Encoding]::UTF8)) }
        catch { $failure = 'input file not readable: ' + $_.Exception.Message }
        if (-not $failure -and $message -eq '') { $failure = "input file is empty: $MessagePath" }
        if (-not $failure -and $Ask) {
            if (-not (Read-WakeAnswer)) { $failure = 'the service did not confirm that the agent is idle, nothing sent' }
            elseif ($NotAfter -and (Test-WakeTooLate $NotAfter)) { $failure = "too late: the input was allowed until $NotAfter, nothing sent" }
        }
        if (-not $failure) {
            Write-WakeStep 'typing'
            try { $result = [AgentConsoleInjector]::Send($ProcessId, $message, 700) }
            catch { $failure = $_.Exception.Message; Write-WakeStep 'failed' }
        }
        # Квитанция — до снятия замка и только после Enter: второй будильник того же ввода
        # ждёт этот замок и по квитанции поймёт, что печатать уже не нужно.
        if (-not $failure -and $ReceiptPath) {
            try { [IO.File]::WriteAllText($ReceiptPath, (Get-Date).ToUniversalTime().ToString('o'), (New-Object Text.UTF8Encoding $false)) }
            catch { $result += '; receipt not written: ' + $_.Exception.Message }
        }
        Remove-MessageFile
    }
}
finally { $lock.ReleaseMutex(); $lock.Dispose() }

$lockNote = " (waited for the console $waited ms)"
if ($failure) { Write-WakeLog ("FAIL $failure" + $lockNote) } else { Write-WakeLog ($result + $lockNote) }
if ($failure) { exit 1 }
exit 0
