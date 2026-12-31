# Доставка строки в консоль агента — до подтверждения (супервизор Windows).
#
# Строку в консоль простаивающей сессии Claude печатает будильник (wake-agent.ps1): задание
# по расписанию, событие таймера, которое слушатель сессии не забрал, пробуждение после сбоя.
# Будильник — отдельный процесс и печатает по одному на консоль (замок до 30 с). Раньше
# супервизор запускал его и сразу считал строку доставленной: отмечал задание выполненным,
# событие таймера — доставленным. Не дождался будильник замка или не прицепился к консоли —
# строка пропадала, и агент её так и не видел.
#
# Теперь строка живёт здесь, пока будильник не положит квитанцию (её пишут только после
# Enter). Источник (расписание, ящик таймеров) отмечает доставку только по квитанции, а до
# неё повторяет попытки. Ровно один раз:
#   - на ключ ввода — одна попытка в воздухе; повтор — только после выхода прежнего будильника;
#   - имя файла ввода и квитанции выведено из ключа: панель, перезапущенная посреди попытки,
#     найдёт квитанцию прежней и не напечатает строку второй раз;
#   - квитанция снимается только после того, как источник записал отметку
#     (Confirm-ConsoleInputDone): не записалась — квитанция переживает и перезапуск панели;
#   - будильник читает файл и проверяет квитанцию уже под замком консоли;
#   - файл ввода не из учёта — в агента печатают от имени прежней службы (её будильник или держатель
#     консоли, который замка не знает): пока не кончит, новых вводов нет (Test-ConsoleInputObstacle);
#   - пометка .unclear службы Node (console-core/console-input.mjs): Enter мог уйти — не печатается.
#
# Здесь только функции и никаких действий: модуль подключается тестом.

. (Join-Path $PSScriptRoot 'i18n.ps1')

# Пауза перед повтором: первая и предел (дальше — вдвое). Одна правда с службой Linux и macOS —
# console-core\console-retry.json (его читает console-core\console-retry.mjs).
$script:consoleRetryTable = [IO.File]::ReadAllText((Join-Path (Split-Path $PSScriptRoot -Parent) 'console-core\console-retry.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
$script:consoleInputRetrySeconds = [int]$script:consoleRetryTable.firstSeconds
$script:consoleInputRetryMaxSeconds = [int]$script:consoleRetryTable.maxSeconds
$script:consoleInputReceiptHours = 2      # квитанция старше — от прошлого срабатывания, не наша
$script:consoleInputInFlightSeconds = 150   # дольше чужой ввод не идёт — IN_FLIGHT_MS в console-input.mjs
$script:consoleInputLeftoverHours = 24    # брошенные файлы ввода и квитанции старше — мусор

function New-ConsoleInputQueue { return @{} }

# Файл ввода и квитанция по ключу. Ключ — от источника («schedule|…», «timer|…»), в имени —
# только его хэш: ключ бывает длинным и с недопустимыми в имени файла знаками.
function Get-ConsoleInputPaths([string]$Dir, [string]$Key) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $bytes = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Key)) } finally { $sha.Dispose() }
    $name = 'panel-prompt-' + (-join ($bytes[0..11] | ForEach-Object { $_.ToString('x2') }))
    $file = Join-Path $Dir ($name + '.txt')
    return [pscustomobject]@{ File = $file; Receipt = ($file + '.sent'); Unclear = ($file + '.unclear') }
}

# Печатает ли в агента с этим каталогом кто-то, кого нет в учёте. Разовые файлы пробуждений (32 знака в
# имени) не в счёт: их печатает только будильник, а он ждёт замка консоли.
function Test-ConsoleInputObstacle($Queue, [string]$Dir, $Now) {
    if (-not [IO.Directory]::Exists($Dir)) { return $false }
    $own = @{}
    foreach ($entry in $Queue.Values) { $own[[string]$entry.File] = $true }
    foreach ($file in [IO.Directory]::GetFiles($Dir, 'panel-prompt-*')) {
        if ($file -cnotmatch '[\\/]panel-prompt-[0-9a-f]{24}\.txt$' -or $own.ContainsKey($file) -or [IO.File]::Exists($file + '.sent')) { continue }
        if ([IO.File]::GetLastWriteTime($file) -ge $Now.AddSeconds(-$script:consoleInputInFlightSeconds)) { return $true }
    }
    return $false
}

function Remove-ConsoleInputFile([string]$Path) {
    try { if ([IO.File]::Exists($Path)) { [IO.File]::Delete($Path) } }
    catch { Write-ConsoleInputNote (Get-PanelText 'ps.log.console_input_file' @{ path = $Path; error = $_.Exception.Message } -Lang 'ru') }
}

# Журнал — функцией панели, если она есть (в тесте её может не быть); журнал — по-русски.
function Write-ConsoleInputNote([string]$Text) {
    if (Get-Command Write-SupervisorLog -ErrorAction SilentlyContinue) { Write-SupervisorLog $Text }
}

# Пауза после неудачи: 10 с, 20 с, 40 с… до 10 мин. Консоль, которая не принимает ввод
# совсем (агент запущен с повышенными правами), не стоит процесса будильника каждые 10 с.
function Set-ConsoleInputRetry($Entry, $Now) {
    $Entry.Failures++
    $seconds = [Math]::Min($script:consoleInputRetryMaxSeconds, $script:consoleInputRetrySeconds * [Math]::Pow(2, [Math]::Min(10, $Entry.Failures - 1)))
    $Entry.RetryAt = $Now.AddSeconds($seconds)
}

function Close-ConsoleInputProcess($Entry) {
    if ($Entry.Process -is [IDisposable]) { $Entry.Process.Dispose() }
    $Entry.Process = $null
}

# Где ввод сейчас. Только смотрит и подводит итог вышедшей попытки, ничего не запускает:
#   none    — ввода с таким ключом нет;
#   pending — будильник ещё работает;
#   sent    — строка напечатана: ввод снят с учёта, квитанция остаётся до отметки
#             источника (Confirm-ConsoleInputDone);
#   failed  — попытка только что кончилась без квитанции (повтор — после паузы);
#   waiting — прошлая попытка не удалась, пауза ещё идёт;
#   ready   — прошлая попытка не удалась, пора повторить (Start-ConsoleInputAttempt).
function Update-ConsoleInput($Queue, [string]$Key, $Now = (Get-Date)) {
    $entry = $Queue[$Key]
    if (-not $entry) { return 'none' }
    if ($entry.Abandoned) {
        # Источник от ввода отказался, а будильник ещё работал: дождались — убираем за ним.
        if ($entry.Process -and -not $entry.Process.HasExited) { return 'pending' }
        Close-ConsoleInputProcess $entry
        Remove-ConsoleInputFile $entry.File
        Remove-ConsoleInputFile $entry.Receipt
        $Queue.Remove($Key)
        return 'none'
    }
    if ($entry.Process) {
        if (-not $entry.Process.HasExited) { return 'pending' }
        # Код 0 будильник отдаёт только после Enter (или когда ввод уже напечатал другой) —
        # это тоже квитанция, если сам файл квитанции записать не удалось.
        $exitedOk = ($entry.Process.ExitCode -eq 0)
        Close-ConsoleInputProcess $entry
        if ($exitedOk -or [IO.File]::Exists($entry.Receipt)) {
            Remove-ConsoleInputFile $entry.File
            $Queue.Remove($Key)
            return 'sent'
        }
        Set-ConsoleInputRetry $entry $Now
        return 'failed'
    }
    if ($Now -lt $entry.RetryAt) { return 'waiting' }
    return 'ready'
}

# Источник записал отметку о доставке: квитанция и файл больше не нужны.
function Confirm-ConsoleInputDone([string]$Dir, [string]$Key) {
    if (-not $Dir) { return }
    $paths = Get-ConsoleInputPaths $Dir $Key
    Remove-ConsoleInputFile $paths.Receipt
    Remove-ConsoleInputFile $paths.File
    Remove-ConsoleInputFile $paths.Unclear
}

# Каждый тик, пока есть брошенные вводы: будильник вышел — убрать его файлы.
function Clear-AbandonedConsoleInputs($Queue, $Now = (Get-Date)) {
    foreach ($key in @($Queue.Keys)) { if ($Queue[$key].Abandoned) { [void](Update-ConsoleInput $Queue $key $Now) } }
}

# Брошенные файлы ввода и квитанции каталога (панель упала посреди попытки, источник
# больше не повторяет ввод) — прочь, кроме тех, что сейчас в работе.
function Clear-ConsoleInputLeftovers($Queue, [string]$Dir, $Now) {
    if (-not [IO.Directory]::Exists($Dir)) { return }
    $busy = @{}
    foreach ($entry in $Queue.Values) { $busy[$entry.File] = $true; $busy[$entry.Receipt] = $true }
    $limit = $Now.AddHours(-$script:consoleInputLeftoverHours)
    foreach ($file in [IO.Directory]::GetFiles($Dir, 'panel-prompt-*')) {
        if ($busy.ContainsKey($file)) { continue }
        try { if ([IO.File]::GetLastWriteTime($file) -lt $limit) { [IO.File]::Delete($file) } }
        catch { Write-ConsoleInputNote (Get-PanelText 'ps.log.console_input_file' @{ path = $file; error = $_.Exception.Message } -Lang 'ru') }
    }
}

# Новая попытка ввода: зовётся, когда Update-ConsoleInput ответил none или ready и агент
# готов принять строку (простаивает). Возвращает sent (свежая квитанция прежней панели уже
# есть — печатать не нужно, источник отмечает и зовёт Confirm-ConsoleInputDone) или pending — и тогда,
# когда у прежней службы исход неясен: ввода не будет, источник сдастся по своему сроку.
# Launch(file, receipt, pid) запускает будильник и отдаёт его процесс; не запустился —
# исключение наружу, попытка засчитана неудачной.
function Start-ConsoleInputAttempt($Queue, [string]$Key, [string]$Dir, [int]$ProcessId, [string]$Text, [scriptblock]$Launch, $Now = (Get-Date)) {
    $entry = $Queue[$Key]
    if ($entry -and ($entry.Process -or $entry.Abandoned)) { return 'pending' }
    if (-not $entry) {
        if (-not [IO.Directory]::Exists($Dir)) { [void][IO.Directory]::CreateDirectory($Dir) }
        $paths = Get-ConsoleInputPaths $Dir $Key
        if ([IO.File]::Exists($paths.Receipt)) {
            # Свежая — напечатано попыткой прежней панели, а отметить она не успела. Старая —
            # от прошлого срабатывания того же задания: этому срабатыванию она не ответ.
            if ([IO.File]::GetLastWriteTime($paths.Receipt) -ge $Now.AddHours(-$script:consoleInputReceiptHours)) { return 'sent' }
            Remove-ConsoleInputFile $paths.Receipt
        }
        if ([IO.File]::Exists($paths.Unclear)) {
            if ([IO.File]::GetLastWriteTime($paths.Unclear) -ge $Now.AddHours(-$script:consoleInputReceiptHours)) { return 'pending' }
            Remove-ConsoleInputFile $paths.Unclear
        }
        Clear-ConsoleInputLeftovers $Queue $Dir $Now
        $entry = @{ File = $paths.File; Receipt = $paths.Receipt; Text = $Text; Process = $null; RetryAt = [DateTime]::MinValue; Failures = 0; Abandoned = $false }
        $Queue[$Key] = $entry
    }
    $tmp = $null
    try {
        # Через временный файл и переименование: будильник прежней панели, если он ещё жив,
        # прочтёт либо старый текст целиком, либо новый, а не обрезок. Без BOM: будильник
        # читает UTF-8, и метка порядка байт попала бы в начало строки. Текст — из учёта:
        # будильник удаляет файл после попытки.
        $tmp = '{0}.tmp-{1}' -f $entry.File, [guid]::NewGuid().ToString('N')
        [IO.File]::WriteAllText($tmp, [string]$entry.Text, (New-Object Text.UTF8Encoding $false))
        if ([IO.File]::Exists($entry.File)) { [IO.File]::Replace($tmp, $entry.File, [NullString]::Value) } else { [IO.File]::Move($tmp, $entry.File) }
        $entry.Process = & $Launch $entry.File $entry.Receipt $ProcessId
        if (-not $entry.Process) { throw (Get-PanelText 'ps.console_input.not_started') }
    }
    catch {
        if ($tmp) { Remove-ConsoleInputFile $tmp }
        Remove-ConsoleInputFile $entry.File
        Set-ConsoleInputRetry $entry $Now
        throw
    }
    return 'pending'
}

# Источник сдался или пропал (задание сдано через 15 минут, строка агента исчезла): ввод снят
# с учёта. Будильник в воздухе доживает сам, а его файлы убирает Clear-AbandonedConsoleInputs,
# когда он выйдет: оставленная квитанция иначе сошла бы за ответ следующему срабатыванию.
function Remove-ConsoleInput($Queue, [string]$Key) {
    $entry = $Queue[$Key]
    if (-not $entry) { return }
    if ($entry.Process -and -not $entry.Process.HasExited) { $entry.Abandoned = $true; return }
    Close-ConsoleInputProcess $entry
    Remove-ConsoleInputFile $entry.File
    Remove-ConsoleInputFile $entry.Receipt
    $Queue.Remove($Key)
}
