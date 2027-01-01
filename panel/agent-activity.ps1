# Чтение состояния агента Claude Code из транскрипта сессии (.jsonl).
#
# Вынесено из launch-all.ps1 отдельным модулем ради одной вещи: эту логику надо
# уметь проверять исполнением, а launch-all.ps1 при загрузке ПОДНИМАЕТ агентов,
# поэтому в тест его не подключить. Здесь только функции и никаких действий.

. (Join-Path $PSScriptRoot 'i18n.ps1')

# Разбор и чтение повторены в Node (console-core/transcript-activity.mjs): они идут на каждую новую запись
# работающего агента, и запуск node ради них стоил бы дороже самого разбора. Одни ответы на один файл
# держит tests\fixtures\supervisor-parity\transcript-activity.json.

# Запись транскрипта. ConvertFrom-Json отвергает верный JSON, если у объекта ключи отличаются только
# регистром или ключ пустой (вход инструмента бывает любым): запись пропала бы, и состояние решила бы
# предыдущая. Такую разбирает JavaScriptSerializer. Не JSON — исключение.
function ConvertFrom-TranscriptLine([string]$Line) {
    try { return ($Line | ConvertFrom-Json) }
    catch {
        Add-Type -AssemblyName System.Web.Extensions
        $json = New-Object Web.Script.Serialization.JavaScriptSerializer
        $json.MaxJsonLength = [int]::MaxValue
        $json.RecursionLimit = 1000   # своё ограничение — 100 уровней: вход инструмента бывает глубже
        return $json.DeserializeObject($Line)
    }
}

# Записи, которые пишет обвязка, а не работа агента. По ним нельзя судить,
# занят он или нет, поэтому при поиске «последнего содержательного» их пропускаем.
# ВНИМАНИЕ: набор ниже — БЕЛЫЙ список содержательных типов, а не чёрный список служебных
# (жалоба оператора 02.09.2026). Раньше здесь перечислялись служебные типы, а «всё прочее»
# считалось содержательным. Обвязка Claude Code со временем завела новые служебные записи,
# и каждая, оказавшись последней, выдавала простаивающего агента за работающего. В живых
# транскриптах на 02.09.2026 таких набралось четыре: `bridge-session` (метаданные моста
# «продолжить с другого устройства»), `atis-latch`, `ai-title` (автозаголовок сессии),
# `cost-state` (учёт токенов) — 145 записей суммарно. Главная из них, `bridge-session`,
# дописывается САМА, без участия агента: отсюда и «неделю не пользовался, а панель пишет
# «работает»».
#
# Чёрный список здесь неисправим по природе: он защищает ровно до следующего обновления
# Claude Code, причём молча. Белый — перечисляет то, что мы понимаем, а любую незнакомую
# запись трактует как служебную.
#
# Правило одно: ответ даёт последняя запись, о которой известно, что она значит. Служебная и незнакомая
# его не меняют — ни в «работает», ни в «простаивает». Не прочиталось или не нашлось — «работает»: по
# ложному «простаивает» агента усыпили бы посреди хода, и работа пропала бы. Ложное «работает» дешевле,
# но тоже ошибка (агент не засыпает, вставший выглядит занятым), поэтому запись значит «работает»,
# только если за ней действительно идёт ход.
$meaningfulRecordTypes = @('assistant', 'user')

# Виды обрыва, при которых будить агента БЕСПОЛЕЗНО: пока оператор не залогинится
# руками, любая попытка упрётся в ту же стену. Признак машинный — поле `error` самой
# записи, а не разбор текста сообщения (текст у одного и того же отказа разный:
# «Please run /login · API Error: 403», «OAuth access token has expired», «Failed to
# authenticate. API Error: 401 …»).
#
# Разделение выведено из реальных транскриптов (11.08.2026, 39 911 записей об обрывах):
#   authentication_failed  32653  — разлогин, будить нельзя
#   invalid_request         7004  — обрыв запроса, будить осмысленно
#   server_error             166  — перегрузка, будить осмысленно
#   rate_limit                83  — лимит, будить осмысленно (пройдёт само)
#   oauth_org_not_allowed      5  — доступ организации, тоже человек
$authErrorKinds = @('authentication_failed', 'oauth_org_not_allowed')

# Занятость выводим из СТРУКТУРЫ последней записи, а не из прироста файла.
# Прирост — обманчивый признак: пока идёт длинный инструмент (прогон тестов на
# 4 минуты, ssh, сборка), в транскрипт не дописывается ничего, и агент выглядел
# «простаивающим», хотя в консоли тикал таймер. Замечено оператором 2026-08-07.
#
# Что означает последняя содержательная запись:
#   assistant + isApiErrorMessage  — сессию оборвало, стоит и ждёт человека
#                                    (StallKind: 'auth' — нужен логин, 'transient' — можно будить);
#   assistant с блоком tool_use    — инструмент запущен, ответа ещё нет  → работает;
#   assistant, stop_reason=tool_use — размышление или текст перед вызовом инструмента (ответ пишется
#                                    кусками, до следующего бывает две минуты) → работает;
#   assistant прочий               — ход завершён, ответ отдан           → простаивает;
#   user «[Request interrupted…»   — ход прервал человек                 → простаивает;
#   user с toolEndsTurn            — ответ инструмента, которым ход кончается: так сдаёт работу
#                                    помощник (session-helpers.ps1)      → простаивает;
#   user прочий (и tool_result, и isMeta: так приходят сообщения канала) — мяч у модели → работает.
#
# Записи user, на которые модель не отвечает, — служебные, ответ остаётся прежним:
#   isCompactSummary               — пересказ после сжатия: после законченного хода за ним тишина, а
#                                    посреди хода остаётся «работает»;
#   queueTranscriptOnly            — итог фоновой задачи, показанный только в истории;
#   вывод команд, набранных человеком («/…», «!…»); навык, вызванный так же, пишет следом обычную запись.
# queue-operation — тоже служебная: взятое из очереди сразу приходит записью user, снятое (remove) хода
# не начинает, а очередь убитого процесса так и остаётся без пары — считать её нельзя.
$transcriptLocalCommand = '^\s*<(?:local-command-(?:stdout|stderr|caveat)|command-(?:name|message|args)|bash-(?:input|stdout|stderr|exit-code))>'
$transcriptInterrupted = '^\s*\[Request interrupted by user'

# Первый текст записи user: содержание бывает строкой и списком блоков.
function Get-TranscriptUserText($Record) {
    $content = $Record.message.content
    if ($content -is [string]) { return $content }
    foreach ($block in @($content)) { if ([string]$block.type -ceq 'text') { return [string]$block.text } }
    return ''
}

# Время записи (UTC) или $null.
function Get-TranscriptRecordTime($Record) {
    $parsed = [datetime]::MinValue
    $styles = [Globalization.DateTimeStyles]::AdjustToUniversal -bor [Globalization.DateTimeStyles]::AssumeUniversal
    if ([datetime]::TryParse([string]$Record.timestamp, [Globalization.CultureInfo]::InvariantCulture, $styles, [ref]$parsed)) { return $parsed }
    return $null
}

# Ответ: Busy, Stall, StallKind и At — время записи (UTC или $null); служебная — $null.
function Get-TranscriptRecordActivity($Record) {
    $type = [string]$Record.type
    # Незнакомая запись — служебная (см. разбор белого списка выше).
    if ($meaningfulRecordTypes -cnotcontains $type) { return $null }
    if ($type -ceq 'assistant' -and $Record.isApiErrorMessage) {
        $stamp = $(if ($Record.timestamp) { [string]$Record.timestamp } else { 'unknown' })
        # Неизвестный/отсутствующий код трактуем как 'transient': будить впустую —
        # потеря контекста на одного агента, НЕ будить настоящий обрыв — стоящая
        # сессия до прихода оператора. Второе дороже, поэтому default мягкий.
        $kind = $(if ($authErrorKinds -contains [string]$Record.error) { 'auth' } else { 'transient' })
        return [pscustomobject]@{ Busy = $false; Stall = $stamp; StallKind = $kind; At = (Get-TranscriptRecordTime $Record) }
    }
    if ($type -ceq 'user') {
        if ($Record.isCompactSummary -or $Record.queueTranscriptOnly) { return $null }
        $text = Get-TranscriptUserText $Record
        if ($text -cmatch $transcriptLocalCommand) { return $null }
        $busy = $Record.toolEndsTurn -ne $true -and $text -cnotmatch $transcriptInterrupted
    }
    else {
        $content = $Record.message.content
        $blocks = @()
        if ($content -isnot [string]) { $blocks = @($content | ForEach-Object { [string]$_.type }) }
        $busy = [string]$Record.message.stop_reason -ceq 'tool_use' -or $blocks -ccontains 'tool_use'
    }
    return [pscustomobject]@{ Busy = $busy; Stall = $null; StallKind = $null; At = (Get-TranscriptRecordTime $Record) }
}

# Занятость агента, чей процесс запущен в $StartedAt: ход, начатый прежним процессом, с ним и кончился.
# Обрыв остаётся обрывом — его будят и после перезапуска. Время запуска или записи неизвестно ($null) —
# ответ по записи. То же — activitySince в transcript-activity.mjs.
function Get-ActivitySince($Activity, $StartedAt) {
    if (-not $Activity.Busy -or -not $Activity.At -or -not $StartedAt) { return $Activity }
    if ($Activity.At -ge ([datetime]$StartedAt).ToUniversalTime()) { return $Activity }
    return [pscustomobject]@{ Busy = $false; Stall = $null; StallKind = $null; At = $Activity.At }
}

# --- Чтение транскрипта --------------------------------------------------------
#
# Транскрипт бывает в сотни мегабайт и только растёт. Первый раз последняя содержательная запись
# ищется назад от конца, растущим окном; дальше читается только дописанное: одни служебные записи
# прежнего ответа не меняют, недописанная строка ждёт конца. Файл стал короче, другой или перед
# прочитанным местом лежит не то, что было, — поиск заново. Начала файла поиск не достал, а
# содержательной записи нет — «работает»: по «простаивает» агента усыпили бы посреди хода.
$transcriptWindows = @(262144, 1048576, 4194304, 16777216)   # SEARCH_WINDOWS в transcript-activity.mjs
$transcriptPrintBytes = 256                                  # PRINT_BYTES там же
# Дешёвый отсев служебных строк; тип решает разбор JSON.
$transcriptMeaningfulLine = New-Object Text.RegularExpressions.Regex '"type"\s*:\s*"(?:assistant|user)"'
$script:transcriptStates = @{}   # путь → что прочитано (Get-TranscriptState)

function Read-TranscriptPart($Stream, [long]$From, [long]$To) {
    $buffer = New-Object byte[] ([int]($To - $From))
    [void]$Stream.Seek($From, [IO.SeekOrigin]::Begin)
    $done = 0
    while ($done -lt $buffer.Length) {
        $read = $Stream.Read($buffer, $done, $buffer.Length - $done)
        if ($read -le 0) { throw 'the transcript became shorter' }
        $done += $read
    }
    return , $buffer
}

# Байты перед прочитанным местом — строкой: по ним видно, что файл тот же и только вырос.
function Get-TranscriptPrint([byte[]]$Bytes, [int]$End) {
    $take = [Math]::Min($transcriptPrintBytes, $End)
    return [Convert]::ToBase64String($Bytes, $End - $take, $take)
}

# Целые строки от новых к старым: дополнить $Found тем, чего в нём ещё нет.
function Find-TranscriptFacts([byte[]]$Bytes, [int]$From, [int]$To, [hashtable]$Found) {
    if ($To -le $From) { return }
    $lines = [Text.Encoding]::UTF8.GetString($Bytes, $From, $To - $From).Split([char]10)
    for ($i = $lines.Length - 1; $i -ge 0 -and -not ($Found.Activity -and $Found.LastMessage); $i--) {
        if (-not $transcriptMeaningfulLine.IsMatch($lines[$i])) { continue }
        try { $record = ConvertFrom-TranscriptLine $lines[$i] } catch { continue }   # не JSON — не запись
        if (-not $Found.Activity) { $Found.Activity = Get-TranscriptRecordActivity $record }
        if ($Found.LastMessage -or @('user', 'assistant') -cnotcontains [string]$record.type) { continue }
        $at = Get-TranscriptRecordTime $record
        if ($at) { $Found.LastMessage = $at.ToLocalTime() }
    }
}

# Поиск от конца файла. Offset — конец последней целой строки; -1 — в самом большом окне её нет.
function Search-Transcript($Stream, [long]$Size) {
    $found = @{ Activity = $null; LastMessage = $null }
    $offset = [long]-1
    $print = ''
    $low = $Size
    $rest = New-Object byte[] 0   # начало окна до первого перевода строки: запись целиком — в следующем
    foreach ($window in $transcriptWindows) {
        $from = [Math]::Max([long]0, $Size - $window)
        $head = Read-TranscriptPart $Stream $from $low
        $part = New-Object byte[] ($head.Length + $rest.Length)
        [Buffer]::BlockCopy($head, 0, $part, 0, $head.Length)
        [Buffer]::BlockCopy($rest, 0, $part, $head.Length, $rest.Length)
        $low = $from
        $end = $part.Length
        if ($offset -lt 0) {
            $end = [Array]::LastIndexOf($part, [byte]10) + 1
            if ($end -eq 0 -and $from -gt 0) { $rest = $part; continue }
            $offset = $from + $end
        }
        $start = $(if ($from -eq 0) { 0 } else { [Array]::IndexOf($part, [byte]10) + 1 })
        Find-TranscriptFacts $part $start $end $found
        if ($from -eq 0 -or ($found.Activity -and $found.LastMessage)) { break }
        $rest = New-Object byte[] $start
        [Buffer]::BlockCopy($part, 0, $rest, 0, $start)
    }
    if ($offset -gt 0) {
        $before = Read-TranscriptPart $Stream ([Math]::Max([long]0, $offset - $transcriptPrintBytes)) $offset
        $print = Get-TranscriptPrint $before $before.Length
    }
    if (-not $found.Activity) { $found.Activity = [pscustomobject]@{ Busy = ($low -gt 0); Stall = $null; StallKind = $null; At = $null } }
    return @{ Offset = $offset; Print = $print; Activity = $found.Activity; LastMessage = $found.LastMessage }
}

# Дочитать дописанное после $Known; $null — файл не тот или прирост велик: искать заново.
function Read-TranscriptGrowth($Stream, [long]$Size, $Known) {
    if ($Known.Offset -lt 0 -or $Size -lt $Known.Offset -or ($Size - $Known.Offset) -gt $transcriptWindows[-1]) { return $null }
    $own = [int][Math]::Min([long]$transcriptPrintBytes, $Known.Offset)
    $from = $Known.Offset - $own
    $part = Read-TranscriptPart $Stream $from $Size
    if ((Get-TranscriptPrint $part $own) -cne $Known.Print) { return $null }
    $end = [Math]::Max($own, [Array]::LastIndexOf($part, [byte]10) + 1)
    $found = @{ Activity = $null; LastMessage = $null }
    Find-TranscriptFacts $part $own $end $found
    return @{
        Offset = $from + $end; Print = (Get-TranscriptPrint $part $end)
        Activity = $(if ($found.Activity) { $found.Activity } else { $Known.Activity })
        LastMessage = $(if ($found.LastMessage) { $found.LastMessage } else { $Known.LastMessage })
    }
}

# Что известно о транскрипте: Activity, LastMessage ($null — сообщений не нашлось), Changed — время файла.
# Не изменившийся файл не открывается. Файла нет — $null; не открылся (занят другой программой) —
# исключение, запомненное остаётся: прежний ответ берёт вызывающий.
function Get-TranscriptState([string]$Path) {
    $info = [IO.FileInfo]::new($Path)
    if (-not $info.Exists) { return $null }
    $known = $script:transcriptStates[$Path]
    $same = $known -and $known.Created -eq $info.CreationTimeUtc
    if ($same -and $known.Size -eq $info.Length -and $known.Changed -eq $info.LastWriteTime) { return $known }
    # ReadWrite: агент держит файл открытым на запись прямо сейчас. throw — чтобы разбор прервался и
    # там, где ошибки .NET не останавливают ($ErrorActionPreference не Stop).
    try { $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)) }
    catch { throw }
    try {
        $size = $stream.Length
        $state = $(if ($same) { Read-TranscriptGrowth $stream $size $known })
        if (-not $state) { $state = Search-Transcript $stream $size }
    }
    finally { $stream.Dispose() }
    $state.Size = $info.Length
    $state.Changed = $info.LastWriteTime
    $state.Created = $info.CreationTimeUtc
    # Сессии сменяются, а супервизор живёт неделями: прежние пути не копятся.
    if ($script:transcriptStates.Count -ge 1000) { $script:transcriptStates.Clear() }
    $script:transcriptStates[$Path] = $state
    return $state
}

function Get-TranscriptActivity([string]$Transcript) {
    $state = $(if ($Transcript) { Get-TranscriptState $Transcript })
    if (-not $state) { return [pscustomobject]@{ Busy = $false; Stall = $null; StallKind = $null } }
    return $state.Activity
}

# Время последнего сообщения разговора — из самого транскрипта, а не по дате
# изменения файла. Дату файла сдвигает не только разговор: копия профиля на
# другой компьютер, подъём сессии, служебные записи. Владелец видел «17 дн назад»
# у агента, которому не писал месяцами (23.11.2026). Сообщений не нашлось — дата файла.
# Файл занят другой программой — прежнее время, и оно не запоминается как новое.
function Get-TranscriptLastMessageTime([string]$Path) {
    try { $state = Get-TranscriptState $Path }
    catch { $state = $script:transcriptStates[$Path]; if (-not $state) { return [IO.File]::GetLastWriteTime($Path) } }
    if (-not $state) { return $null }
    if ($state.LastMessage) { return $state.LastMessage }
    return $state.Changed
}


# --- Цена агента в памяти -----------------------------------------------------
#
# Замер на живой машине 02.09.2026 (10 поднятых агентов): рабочий набор 7,2 ГБ,
# то есть ~720 МБ на агента, и простаивающий стоит столько же, сколько занятый —
# девять агентов за 2,7 часа израсходовали по 1-2 минуты процессора и всё равно
# держали по 565-667 МБ. Панель обязана показывать эту цену: без неё оператор не
# видит, что поднятый «про запас» агент занимает ОЗУ наравне с работающим.
#
# Считаем по ВСЕМУ дереву процессов агента, а не по корню: корень — это launcher
# powershell (~76 МБ), а настоящая масса висит детьми (claude.exe ~400 МБ плюс
# два bun.exe плагина канала ~125 МБ). По одному корню цифра занизила бы расход
# в девять раз.
#
# Берём WorkingSet, а не PrivateMemorySize. Приватная память включает выгруженное
# в файл подкачки и на том же замере давала 12,2 ГБ против 7,2 ГБ реально занятой
# ОЗУ. На вопрос «отчего машине тяжело» отвечает именно занятая ОЗУ.

# Индекс «родитель -> дети» строится ОДИН раз на снимок и переиспользуется всеми
# строками. Обход без индекса просматривал бы весь список процессов на каждом
# уровне каждого агента, и так — на каждую перерисовку.
function Get-ProcessChildIndex($ById) {
    $index = @{}
    if (-not $ById) { return $index }
    foreach ($process in $ById.Values) {
        $parentId = [int]$process.ParentProcessId
        if (-not $index.ContainsKey($parentId)) { $index[$parentId] = New-Object System.Collections.ArrayList }
        [void]$index[$parentId].Add($process)
    }
    return $index
}

function Get-AgentTreeMemoryMb($ById, $ChildIndex, [int[]]$RootProcessIds) {
    if (-not $ById -or -not $ChildIndex) { return 0 }

    $visited = @{}
    $frontier = New-Object System.Collections.Queue
    foreach ($rootId in @($RootProcessIds | Where-Object { [int]$_ -gt 0 })) {
        if ($ById.ContainsKey([int]$rootId)) { $frontier.Enqueue([int]$rootId) }
    }

    $total = [long]0
    while ($frontier.Count -gt 0) {
        $currentId = [int]$frontier.Dequeue()
        # Набор посещённых нужен по двум независимым причинам, и обе реальны.
        # 1. У строки агента бывает НЕСКОЛЬКО сессий (ProcessIds), их деревья
        #    пересекаются — без набора общий процесс попал бы в сумму дважды.
        # 2. Windows переиспользует номера процессов, и связь «родитель» может
        #    замкнуться в петлю (процесс оказывается сам себе предком). Без
        #    набора обход в этом месте зациклился бы намертво, а панель — это
        #    единственный пульт оператора над флотом.
        if ($visited.ContainsKey($currentId)) { continue }
        $visited[$currentId] = $true

        $process = $ById[$currentId]
        if ($process) { $total += [long]$process.WorkingSetSize }

        foreach ($child in @($ChildIndex[$currentId])) {
            if ($child) { $frontier.Enqueue([int]$child.ProcessId) }
        }
    }

    return [int][Math]::Round($total / 1MB)
}

# Ячейка «Память» в таблице панели. Закрытый агент не занимает ничего, и ноль
# здесь показывать нельзя: он читался бы как «агент есть и бесплатен».
function Format-AgentMemory($Row) {
    $mb = [int]$Row.ПамятьМб
    if ($mb -le 0) { return '-' }
    if ($mb -ge 1024) { return (Get-PanelText 'ps.memory.gb' @{ value = ('{0:N1}' -f ($mb / 1024)) }) }
    return (Get-PanelText 'ps.memory.mb' @{ value = $mb })
}

# Итоговая строка под таблицей. Отвечает на вопрос оператора «сколько это стоит и
# сколько ещё влезет» прямо в пульте, а не разовым замером в переписке.
#
# Оценка «ещё ~N» намеренно исходит из СРЕДНЕГО по уже поднятым агентам, а не из
# зашитой константы: цена агента меняется вместе с версией Claude Code и набором
# плагинов, а зашитое число молча устареет. Резерв вычитается потому, что машине
# нужна память и на всё остальное — браузер, среда разработки, прогон гейта.
function Get-FleetMemoryText([int]$TotalMb, [double]$FreeGb, [double]$TotalGb, [int]$AgentsUp, [double]$ReserveGb = 6.0) {
    $heldGb = $TotalMb / 1024.0
    $text = Get-PanelText 'ps.memory.fleet' @{ held = ('{0:N1}' -f $heldGb); free = ('{0:N1}' -f $FreeGb); total = ('{0:N1}' -f $TotalGb) }
    if ($AgentsUp -le 0 -or $TotalMb -le 0) { return $text }

    $perAgentGb = $heldGb / $AgentsUp
    if ($perAgentGb -le 0) { return $text }
    $room = [int][Math]::Floor(($FreeGb - $ReserveGb) / $perAgentGb)
    if ($room -lt 0) { $room = 0 }
    return ('{0} {1}' -f $text, (Get-PanelText 'ps.memory.room' @{ per = ('{0:N0}' -f ($perAgentGb * 1024)); room = $room }))
}

# Агент стоит дороже, чем его главный процесс: над claude.exe висит launcher —
# powershell, поднявший вкладку и живущий всё время работы агента (76 МБ на
# замере 02.09.2026, то есть 14% цены агента). Он существует ТОЛЬКО ради этого
# агента, поэтому обязан попасть в сумму: иначе оценка «влезет ещё» завышается.
#
# Родитель берётся не «любой», а строго тот, чья командная строка содержит путь
# launcher-скрипта ИМЕННО этого агента. Дедовский способ «поднимись на уровень
# вверх» приписал бы агенту общий Windows Terminal — один процесс на весь флот,
# и его вес размножился бы по всем строкам разом.
#
# Над launcher бывает держатель консоли внутри Liver (node console-host\start.mjs): он
# держит ровно одного агента и тоже входит в его цену — его узнают по пути HolderPath.
function Get-AgentRootProcessIds($ById, [int[]]$ProcessIds, [string]$LauncherPath, [string]$HolderPath = '') {
    $roots = @()
    foreach ($processId in @($ProcessIds | Where-Object { [int]$_ -gt 0 })) {
        $roots += [int]$processId
        if (-not $LauncherPath) { continue }
        $process = $ById[[int]$processId]
        if (-not $process) { continue }
        $parent = $ById[[int]$process.ParentProcessId]
        if (-not $parent -or -not $parent.CommandLine) { continue }
        if ($parent.CommandLine.ToLowerInvariant().Contains($LauncherPath.ToLowerInvariant())) {
            $roots += [int]$parent.ProcessId
            $holder = $ById[[int]$parent.ParentProcessId]
            if ($HolderPath -and $holder -and $holder.CommandLine -and $holder.CommandLine.ToLowerInvariant().Contains($HolderPath.ToLowerInvariant())) {
                $roots += [int]$holder.ProcessId
            }
        }
    }
    return @($roots)
}

# Ширины колонок таблицы под фактическое окно. Колонка «Память» (02.09.2026)
# сделала строку шире 120 знаков, и «Действие» стало обрезаться до «[Остановить…».
# Чинится не подгонкой чисел под сегодняшнее окно, а расчётом: неподвижные колонки
# складываются, остаток делится между «Бот» и «Роль», которые терпят усечение —
# это имена, они узнаются по началу.
function Get-DashboardColumnWidths([int]$ConsoleWidth) {
    $fixed = @{ Провайдер = 9; Модель = 10; Статус = 12; PID = 7; Память = 8; Действие = 14 }
    # 1 знак под курсор «>» плюс 8 разделяющих пробелов между девятью полями.
    $overhead = 1 + 8
    $flexible = $ConsoleWidth - $overhead - ($fixed.Values | Measure-Object -Sum).Sum

    $botMax = 27; $botMin = 14
    $roleMax = 25; $roleMin = 10
    $bot = $botMax
    $role = $roleMax

    if ($flexible -lt ($botMax + $roleMax)) {
        # Сначала ужимается «Роль»: имя бота — то, по чему оператор ищет строку,
        # а роль он и так помнит. До нуля не ужимаем ни одну.
        $role = [Math]::Max($roleMin, $flexible - $botMax)
        if (($bot + $role) -gt $flexible) { $bot = [Math]::Max($botMin, $flexible - $role) }
    }

    return @{ Провайдер = $fixed.Провайдер; Бот = $bot; Роль = $role; Модель = $fixed.Модель
        Статус = $fixed.Статус; PID = $fixed.PID; Память = $fixed.Память; Действие = $fixed.Действие }
}
