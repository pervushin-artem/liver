# Чтение состояния агента Claude Code из транскрипта сессии (.jsonl).
#
# Вынесено из launch-all.ps1 отдельным модулем ради одной вещи: эту логику надо
# уметь проверять исполнением, а launch-all.ps1 при загрузке ПОДНИМАЕТ агентов,
# поэтому в тест его не подключить. Здесь только функции и никаких действий.

. (Join-Path $PSScriptRoot 'i18n.ps1')

# Разбор повторён в Node (console-core/transcript-activity.mjs): он идёт на каждую новую запись
# работающего агента, и запуск node ради него стоил бы дороже самого разбора. Одни ответы на один файл
# держит tests\fixtures\supervisor-parity\transcript-activity.json.

# Последние строки транскрипта. Не открылся (занят другой программой) — исключение, а не «пусто»:
# по пустому работающий агент выглядел бы простаивающим. throw — чтобы разбор прервался и там, где
# ошибки .NET не останавливают ($ErrorActionPreference не Stop).
function Get-TranscriptTailLines([string]$Path, [int]$MaxBytes = 262144, [int]$MaxLines = 15) {
    # ReadWrite в share: агент держит файл открытым на запись прямо сейчас.
    try { $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite) }
    catch { throw }

    try {
        $length = $stream.Length
        $take = [Math]::Min([long]$MaxBytes, $length)
        if ($take -le 0) { return @() }
        $stream.Seek($length - $take, [IO.SeekOrigin]::Begin) | Out-Null
        $buffer = New-Object byte[] $take
        $read = $stream.Read($buffer, 0, [int]$take)
    }
    finally { $stream.Dispose() }

    $lines = @(([Text.Encoding]::UTF8.GetString($buffer, 0, $read)) -split "`n")
    # Первая строка обрезана серединой записи, если читали не с начала файла.
    if ($take -lt $length -and $lines.Count -gt 1) { $lines = @($lines[1..($lines.Count - 1)]) }
    $lines = @($lines | Where-Object { $_.Trim() -ne '' })
    if ($lines.Count -gt $MaxLines) { $lines = @($lines[($lines.Count - $MaxLines)..($lines.Count - 1)]) }
    return $lines
}

# Запись транскрипта. ConvertFrom-Json отвергает верный JSON, если у объекта ключи отличаются только
# регистром или ключ пустой (вход инструмента бывает любым): запись пропала бы, и состояние решила бы
# предыдущая. Такую разбирает JavaScriptSerializer. Не JSON — исключение.
function ConvertFrom-TranscriptLine([string]$Line) {
    try { return ($Line | ConvertFrom-Json) }
    catch {
        Add-Type -AssemblyName System.Web.Extensions
        $json = New-Object Web.Script.Serialization.JavaScriptSerializer
        $json.MaxJsonLength = [int]::MaxValue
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
# Цена ошибки в обе стороны взвешена. Ложное «работает» (как было) вреднее: оператор не даёт
# задачу свободному агенту и ждёт впустую, а по-настоящему вставшая сессия маскируется под
# занятую. Ложное «простаивает» (теоретический риск при появлении нового СОДЕРЖАТЕЛЬНОГО
# типа) дешевле: сообщение оператора просто встанет в очередь агента.
$meaningfulRecordTypes = @('assistant', 'user', 'queue-operation')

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
#   assistant только с текстом     — ход завершён, ответ отдан           → простаивает;
#   user (в т.ч. tool_result)      — мяч на стороне модели               → работает;
#   queue-operation                — в очереди лежит сообщение оператора → работает.
function Get-TranscriptActivity([string]$Transcript) {
    $idle = [pscustomobject]@{ Busy = $false; Stall = $null; StallKind = $null }
    if (-not $Transcript -or -not (Test-Path -LiteralPath $Transcript)) { return $idle }

    $activity = $idle
    $lines = @(Get-TranscriptTailLines $Transcript)
    for ($index = $lines.Count - 1; $index -ge 0; $index--) {
        try { $record = ConvertFrom-TranscriptLine $lines[$index] }
        catch { continue }   # не JSON: строка ещё пишется
        $type = [string]$record.type
        # Незнакомая запись — служебная (см. разбор белого списка выше).
        if ($meaningfulRecordTypes -notcontains $type) { continue }

        if ($type -eq 'assistant' -and $record.isApiErrorMessage) {
            $stamp = $(if ($record.timestamp) { [string]$record.timestamp } else { 'unknown' })
            # Неизвестный/отсутствующий код трактуем как 'transient': будить впустую —
            # потеря контекста на одного агента, НЕ будить настоящий обрыв — стоящая
            # сессия до прихода оператора. Второе дороже, поэтому default мягкий.
            $kind = $(if ($authErrorKinds -contains [string]$record.error) { 'auth' } else { 'transient' })
            $activity = [pscustomobject]@{ Busy = $false; Stall = $stamp; StallKind = $kind }
            break
        }
        if ($type -eq 'assistant') {
            $content = $record.message.content
            $blocks = @()
            if ($content -isnot [string]) { $blocks = @($content | ForEach-Object { [string]$_.type }) }
            $activity = [pscustomobject]@{ Busy = ($blocks -contains 'tool_use'); Stall = $null; StallKind = $null }
            break
        }
        # Осталось ровно два содержательных типа: `user` (мяч на стороне модели) и
        # `queue-operation` (сообщение оператора ждёт в очереди) — ход не закрыт.
        $activity = [pscustomobject]@{ Busy = $true; Stall = $null; StallKind = $null }
        break
    }

    return $activity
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
