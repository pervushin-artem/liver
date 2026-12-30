# Состояние агентов и обмен с веб-панелью — то, что супервизор отдаёт наружу.
#
# Источник истины о том, что делает агент, один: супервизор (launch-all.ps1).
# Только он видит дерево процессов, транскрипт, автомат сна и счётчик
# будильника — «спит», «спит·сбой», «СБОЙ API 2/3» существуют лишь в его памяти.
# Поэтому веб-панель состояние НЕ вычисляет заново (это была бы вторая,
# разъезжающаяся копия), а читает снимок, который супервизор публикует:
#
#   %AGENT_CONSOLE_HOME%\runtime\status.json   — снимок флота (пишет супервизор)
#   %AGENT_CONSOLE_HOME%\runtime\commands\*.json — команды пульта (пишет веб)
#   %AGENT_CONSOLE_HOME%\runtime\results\*.json  — ответы на них (пишет супервизор)
#
# Список состояний и действий — console-core/agent-states.json и
# panel-actions.json; их же читает веб. Подпись, цвет консоли и тон карточки
# берутся оттуда, а не из литералов здесь.

. (Join-Path $PSScriptRoot 'i18n.ps1')
. (Join-Path $PSScriptRoot 'state-since.ps1')

$script:consoleCoreDir = Join-Path (Split-Path $PSScriptRoot -Parent) 'console-core'

function Read-ConsoleCoreJson([string]$Name) {
    $path = Join-Path $script:consoleCoreDir $Name
    return ([IO.File]::ReadAllText($path, [Text.Encoding]::UTF8) | ConvertFrom-Json)
}

# Числа присмотра (сон, подъёмы, расписание, свежесть роутера, лимит) —
# console-core\supervisor-policy.json; тот же файл читает служба Linux и macOS
# (console-core\supervisor-policy.mjs). Читается один раз: спрашивают о нём на каждом проходе.
function Get-SupervisorPolicy {
    if (-not $script:supervisorPolicy) { $script:supervisorPolicy = Read-ConsoleCoreJson 'supervisor-policy.json' }
    return $script:supervisorPolicy
}

function Read-AgentStateCatalog {
    $byCode = [ordered]@{}
    foreach ($state in @((Read-ConsoleCoreJson 'agent-states.json').states)) { $byCode[[string]$state.code] = $state }
    return $byCode
}

function Read-PanelActionCatalog {
    $raw = Read-ConsoleCoreJson 'panel-actions.json'
    $byKey = @{}
    foreach ($action in @($raw.actions)) {
        foreach ($key in @($action.consoleKeys)) {
            if (-not $byKey.ContainsKey([string]$key)) { $byKey[[string]$key] = @() }
            $byKey[[string]$key] += [string]$action.id
        }
    }
    return [pscustomobject]@{
        Ids            = @($raw.actions | ForEach-Object { [string]$_.id })
        Actions        = @($raw.actions)
        ByKey          = $byKey
        NavigationKeys = @($raw.navigationKeys | ForEach-Object { [string]$_ })
    }
}

$script:agentStates = Read-AgentStateCatalog
$script:panelActions = Read-PanelActionCatalog

# Подпись состояния. Неизвестный код — исключение, а не «закрыт»: опечатка в
# коде иначе молча показала бы живого агента закрытым.
function Get-AgentStateLabel([string]$Code, [object[]]$Arguments = @()) {
    $entry = $script:agentStates[$Code]
    if (-not $entry) { throw "неизвестное состояние агента: $Code" }
    if ($Arguments.Count -gt 0 -and $entry.countFormat) { return ([string]$entry.countFormat -f $Arguments) }
    return [string]$entry.label
}

function Get-AgentStateConsoleColor([string]$Code) {
    $entry = $script:agentStates[$Code]
    if (-not $entry) { return [ConsoleColor]::Yellow }
    return [ConsoleColor]([string]$entry.consoleColor)
}

# Какое действие означает клавиша консоли. Enter/Space — одна клавиша на два
# действия: решает наличие процесса, а не текст статуса («без канала» и «ДУБЛЬ»
# — тоже живой агент).
function Resolve-ConsoleKeyAction([string]$Key, [bool]$Alive) {
    $ids = @($script:panelActions.ByKey[$Key])
    if ($ids.Count -eq 0) { return $null }
    if ($ids.Count -eq 1) { return $ids[0] }
    if ($ids -contains 'start' -and $ids -contains 'stop') { return $(if ($Alive) { 'stop' } else { 'start' }) }
    throw "клавиша $Key назначена нескольким действиям: $($ids -join ', ')"
}

# --- С какого момента агент в нынешнем состоянии -----------------------------
#
# Отсчёт — смена КОДА, а не подписи: «СБОЙ API 1/3» → «2/3» тот же эпизод.
# Первое наблюдение — не «с сейчас»: состояние могло начаться задолго до запуска
# супервизора, и «простаивает с ~<время перезапуска>» врало (29.12.2026). Начало при
# первом взгляде — по фактам об агенте (panel/state-since.ps1): простой — с последнего
# хода, «на связи» — с запуска процесса, прочее — по истории агента. Не известно —
# Since = $null, и страница так и пишет. $ReadHistory — id агента → последняя запись
# класса (Get-AgentHistoryLastStateEntry); тест подменяет его.
function New-AgentStateTracker { return @{} }

function Update-AgentStateTracker($Tracker, [object[]]$Rows, [datetime]$Now, [scriptblock]$ReadHistory = { param($id) Get-AgentHistoryLastStateEntry $id }) {
    foreach ($row in $Rows) {
        $key = [string]$row.Key
        $previous = $Tracker[$key]
        if (-not $previous) {
            $code = [string]$row.StateCode
            $catalogEntry = $script:agentStates[$code]
            $class = $(if ($catalogEntry -and $catalogEntry.history) { [string]$catalogEntry.history } else { '' })
            # История — только когда она что-то скажет: для класса running она молчит.
            $history = $null
            # Историю пишут только агенты с движком (Update-AgentHistoryStates): у секретаря её нет.
            if ($class -and $class -ne 'running' -and [string]$row.Kind -ne 'secretary') {
                $agentId = @($key.Split(':', 2))[-1]
                if ($agentId -cmatch '^[a-z0-9]+(?:-[a-z0-9]+)*$') { $history = & $ReadHistory $agentId }
            }
            $first = Get-AgentFirstSightSince $code $class $Now $row.LastActivity $row.ProcessStartedAt $history
            $Tracker[$key] = [pscustomobject]@{ Code = $code; Since = $first.At; Approx = [bool]$first.Approx }
        }
        elseif ($previous.Code -ne [string]$row.StateCode) {
            # Простой и тут — с последнего хода: «запускается» на первом тике не сдвигает его на сейчас.
            $since = $Now
            if ([string]$row.StateCode -eq 'idle') {
                $idleAt = Get-AgentIdleStart $row.LastActivity $row.ProcessStartedAt $Now
                if ($idleAt -and (-not $previous.Since -or $idleAt -ge $previous.Since)) { $since = $idleAt }
            }
            $Tracker[$key] = [pscustomobject]@{ Code = [string]$row.StateCode; Since = $since; Approx = $false }
        }
    }
}

function ConvertTo-IsoTime($Value) {
    if (-not $Value) { return $null }
    # Без InvariantCulture «:» — разделитель времени текущей культуры (fi-FI даёт «10.30.00»),
    # и Date.parse на стороне Node такую строку не прочтёт.
    return ([datetime]$Value).ToUniversalTime().ToString("yyyy-MM-dd'T'HH':'mm':'ss'.'fff'Z'", [Globalization.CultureInfo]::InvariantCulture)
}

# --- Снимок для веб-панели ---------------------------------------------------
#
# В снимок не идёт ничего сверх того, что показывает консоль: ни путей к
# токенам, ни содержимого транскрипта. Каталоги агентов веб выводит сам из
# ключа (вид + имя), а не читает отсюда.
function ConvertTo-AgentStatusSnapshot([object[]]$Rows, $Tracker, $Context) {
    $agents = @()
    foreach ($row in $Rows) {
        $since = $Tracker[[string]$row.Key]
        $agents += [ordered]@{
            key          = [string]$row.Key
            kind         = [string]$row.Kind
            name         = [string]$row.Бот
            role         = [string]$row.Роль
            model        = [string]$row.Модель
            project      = $(if ($row.Project) { [string]$row.Project } else { $null })
            state        = [string]$row.StateCode
            label        = [string]$row.Статус
            since        = $(if ($since) { ConvertTo-IsoTime $since.Since } else { $null })
            sinceApprox  = $(if ($since) { [bool]$since.Approx } else { $true })
            lastActivity = ConvertTo-IsoTime $row.LastActivity
            pid          = $(if ([int]$row.ProcessId -gt 0) { [int]$row.ProcessId } else { $null })
            memoryMb     = $(if ($row.ПамятьМб) { [int]$row.ПамятьМб } else { 0 })
            # Корни дерева процессов агента (лаунчер, держатель консоли, сессии): по ним веб
            # считает память всего дерева вживую (console-core/agent-memory.mjs).
            rootPids     = @($row.RootIds | Where-Object { [int]$_ -gt 0 } | ForEach-Object { [int]$_ })
            disabled     = [bool]$row.Disabled
            outsideTab   = [bool]$row.ВнеВкладки
            # Режим «сессия на чат»: строки чатов, как их видит роутер (docs/ЧАТЫ.md).
            chats        = $(if ($row.Chats) { @($row.Chats | ForEach-Object {
                [ordered]@{ key = [string]$_.key; label = [string]$_.label; profile = [string]$_.profile; state = [string]$_.state
                    queue = [int]$_.queue; lastActivity = [string]$_.lastActivity; blocked = $(if ($_.blocked) { [string]$_.blocked } else { $null })
                    limitUntil = $(if ($_.limitUntil) { [string]$_.limitUntil } else { $null }) } }) } else { $null })
            # Лимит подписки (состояние limit): срок или $null и чей — для «Требуют внимания» веба.
            limit        = $(if ([string]$row.StateCode -eq 'limit') { [ordered]@{ until = $(if ($row.LimitUntil) { [string]$row.LimitUntil } else { $null }); engine = [string]$row.Kind } } else { $null })
        }
    }
    return [ordered]@{
        version      = 1
        supervisor   = [ordered]@{ pid = [int]$Context.Pid; mode = [string]$Context.Mode; startedAt = (ConvertTo-IsoTime $Context.StartedAt) }
        writtenAt    = (ConvertTo-IsoTime $Context.Now)
        sleepEnabled = [bool]$Context.SleepEnabled
        notice       = $(if ($Context.Notice) { [string]$Context.Notice } else { $null })
        agents       = $agents
    }
}

# --- История агента: вкладка «История» карточки веб-панели --------------------
#
# Тот же журнал, что пишет служба Linux и macOS и читает веб (console-core/agent-history.mjs):
# %AGENT_CONSOLE_HOME%\agent-history\<id>.jsonl, строка — { id, time, kind, params }, только
# дописывание, больше 256 КБ — в <id>.jsonl.1. Супервизор пишет смену класса состояния
# (поле history в agent-states.json): «работает» и «простаивает» — один класс, переходные
# (null) не пишутся. Сбой записи не роняет пульт.
$script:agentHistoryMaxBytes = 256KB

function Get-AgentHistoryDir { return (Join-Path (Get-AgentConsoleHome) 'agent-history') }

function ConvertTo-HistoryBase36([long]$Value) {
    $digits = '0123456789abcdefghijklmnopqrstuvwxyz'
    $out = ''
    do { $out = $digits[[int]($Value % 36)] + $out; $Value = [long][math]::Floor($Value / 36) } while ($Value -gt 0)
    return $out
}

function Add-AgentHistoryEvent([string]$AgentId, [string]$Kind, $Params, [datetime]$Now = (Get-Date)) {
    if ($AgentId -cnotmatch '^[a-z0-9]+(?:-[a-z0-9]+)*$') { return $null }
    try {
        $dir = Get-AgentHistoryDir
        if (-not [IO.Directory]::Exists($dir)) { [void][IO.Directory]::CreateDirectory($dir) }
        $path = Join-Path $dir ($AgentId + '.jsonl')
        if ([IO.File]::Exists($path) -and (New-Object IO.FileInfo $path).Length -gt $script:agentHistoryMaxBytes) { Move-Item -LiteralPath $path -Destination "$path.1" -Force -ErrorAction Stop }
        $ms = [DateTimeOffset]::new($Now.ToUniversalTime()).ToUnixTimeMilliseconds()
        $entry = [ordered]@{
            id     = '{0}-{1}' -f (ConvertTo-HistoryBase36 $ms), [guid]::NewGuid().ToString('N').Substring(0, 6)
            time   = ConvertTo-IsoTime $Now
            kind   = $Kind
            params = $(if ($Params) { $Params } else { [ordered]@{} })
        }
        $line = ConvertTo-Json -InputObject $entry -Compress -Depth 4
        [IO.File]::AppendAllText($path, $line + "`n", (New-Object Text.UTF8Encoding $false))
        return $entry
    }
    catch { return $null }   # история — удобство: её сбой не должен ронять пульт
}

# Последний записанный класс состояния: после перезапуска супервизора не повторять его.
function Get-AgentHistoryLastState([string]$AgentId) {
    $entry = Get-AgentHistoryLastStateEntry $AgentId
    if ($entry) { return [string]$entry.State }
    return $null
}

# Последняя запись класса: @{ State; Time } — с какого момента агент в этом классе (Time — строка ISO).
function Get-AgentHistoryLastStateEntry([string]$AgentId) {
    $path = Join-Path (Get-AgentHistoryDir) ($AgentId + '.jsonl')
    foreach ($file in @($path, "$path.1")) {
        if (-not [IO.File]::Exists($file)) { continue }
        # Файл может держать на дописывании другой процесс — тогда «не знаем», а не сбой обхода.
        try { $lines = @([IO.File]::ReadAllLines($file, [Text.Encoding]::UTF8)) } catch { return $null }
        for ($i = $lines.Count - 1; $i -ge 0; $i--) {
            # ConvertFrom-Json в PowerShell 5.1 медленный: разбираем только строки состояния.
            if ($lines[$i] -notlike '*"kind":"state"*') { continue }
            try { $entry = $lines[$i] | ConvertFrom-Json } catch { continue }
            if ($entry -and [string]$entry.kind -eq 'state' -and $entry.params -and $entry.params.state) { return @{ State = [string]$entry.params.state; Time = $entry.time } }
        }
    }
    return $null
}

# Смена состояния в историю. $Memory — хеш «id агента → последний класс» на всё время
# супервизора; агенты без движка (секретарь) не пишутся.
function Update-AgentHistoryStates($Memory, [object[]]$Rows, [datetime]$Now) {
    foreach ($row in $Rows) {
        $engine = Get-RowEngine $row
        if (-not $engine) { continue }
        $id = @(([string]$row.Key).Split(':', 2))[-1]
        $state = $script:agentStates[[string]$row.StateCode]
        $class = $(if ($state -and $state.history) { [string]$state.history } else { '' })
        if (-not $class) { continue }
        if (-not $Memory.ContainsKey($id)) { $Memory[$id] = Get-AgentHistoryLastState $id }
        $from = $Memory[$id]
        if ($from -ceq $class) { continue }
        $Memory[$id] = $class
        # Поля без значения не пишутся — как у службы Linux и macOS (agent-history.mjs); формат
        # держит общий золотой набор tests/fixtures/agent-history-states.json.
        $params = [ordered]@{ state = $class }
        if ($from) { $params.from = [string]$from }
        if ($class -eq 'limit') {
            $params.engine = [string]$engine.id
            if ($row.LimitUntil) { $params.until = [string]$row.LimitUntil }
        }
        [void](Add-AgentHistoryEvent $id 'state' $params $Now)
    }
}

function Get-PanelRuntimeDir { return (Join-Path (Get-AgentConsoleHome) 'runtime') }

# Один супервизор на реестр. У реестра по умолчанию имя прежнее — панель старой
# версии, ещё открытая во время переезда, его узнаёт. Временный реестр (проверки,
# AGENT_CONSOLE_HOME) получает своё имя и не упирается в живую панель.
# Двойник для службы Node — supervisorMutexName (console-core/platform/win-mutex.mjs): имя одно
# у обоих, его держит tests/test-platform-win-mutex.mjs (золотой набор и исполнение здесь).
function Get-PanelMutexName {
    $home_ = [IO.Path]::GetFullPath((Get-AgentConsoleHome)).TrimEnd('\').ToLowerInvariant()
    $default = [IO.Path]::GetFullPath((Get-AgentDataDir 'panel')).TrimEnd('\').ToLowerInvariant()
    if ($home_ -eq $default) { return 'Local\AgentConsolePanel' }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hash = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($home_)) } finally { $sha.Dispose() }
    return ('Local\AgentConsolePanel-' + (($hash[0..7] | ForEach-Object { $_.ToString('x2') }) -join ''))
}

function Write-AgentStatusSnapshot([string]$Path, $Snapshot) {
    # -InputObject, а не конвейер: конвейер развернул бы массив из одного агента.
    $json = ConvertTo-Json -InputObject $Snapshot -Depth 6 -Compress
    Write-Utf8NoBomAtomic $Path $json
}

# --- Команды от веб-панели ---------------------------------------------------
#
# Файл команды — {id, action, target?, value?, issuedAt}. Принимается только то,
# что есть в каталоге действий; цель — ключ вида «claude:<id>». Просроченная
# команда не исполняется: «запустить» двухминутной давности, пришедшая после
# того, как оператор передумал, хуже, чем никакая.
function Read-PanelCommands([string]$Dir, [string[]]$KnownActions, [datetime]$Now, [int]$MaxAgeSeconds = 120) {
    $commands = @()
    if (-not [IO.Directory]::Exists($Dir)) { return $commands }
    foreach ($file in @([IO.Directory]::GetFiles($Dir, '*.json') | Sort-Object)) {
        $id = [IO.Path]::GetFileNameWithoutExtension($file)
        if ($id -notmatch '^[A-Za-z0-9_-]{8,64}$') { continue }   # чужой файл — не наш, ответить некуда
        $text = $null
        try { $text = [IO.File]::ReadAllText($file, [Text.Encoding]::UTF8) } catch { continue }
        try { [IO.File]::Delete($file) } catch { continue }   # не удалось забрать — заберём на следующем тике
        $command = [pscustomobject]@{ Id = $id; Action = ''; Target = ''; Value = ''; Error = '' }
        try { $raw = $text | ConvertFrom-Json } catch { $command.Error = Get-PanelText 'ps.command.unparsed'; $commands += $command; continue }
        $command.Action = [string]$raw.action
        $command.Target = [string]$raw.target
        $command.Value = [string]$raw.value
        $issued = [datetime]::MinValue
        if ($KnownActions -notcontains $command.Action) { $command.Error = Get-PanelText 'ps.action.unknown' @{ action = $command.Action } }
        elseif ($command.Target -and $command.Target -notmatch '^(claude|codex|secretary):[^\\/:*?"<>|]{1,80}$') { $command.Error = Get-PanelText 'ps.command.bad_target' }
        elseif ($command.Value.Length -gt 64) { $command.Error = Get-PanelText 'ps.command.value_too_long' }
        elseif (-not [datetime]::TryParse([string]$raw.issuedAt, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind, [ref]$issued)) { $command.Error = Get-PanelText 'ps.command.no_time' }
        elseif ([Math]::Abs(($Now.ToUniversalTime() - $issued.ToUniversalTime()).TotalSeconds) -gt $MaxAgeSeconds) { $command.Error = Get-PanelText 'ps.command.expired' }
        $commands += $command
    }
    return $commands
}

function Write-PanelCommandResult([string]$Dir, [string]$Id, [bool]$Ok, [string]$Message, [datetime]$Now = (Get-Date)) {
    $body = ConvertTo-Json -InputObject ([ordered]@{ id = $Id; ok = $Ok; message = $Message; at = (ConvertTo-IsoTime $Now) }) -Compress
    Write-Utf8NoBomAtomic (Join-Path $Dir "$Id.json") $body
}

# Ответы нужны странице секунды; копить их бесконечно незачем.
function Remove-StalePanelResults([string]$Dir, [datetime]$Now, [int]$MaxAgeMinutes = 10) {
    if (-not [IO.Directory]::Exists($Dir)) { return }
    foreach ($file in [IO.Directory]::GetFiles($Dir, '*.json')) {
        try { if (($Now - [IO.File]::GetLastWriteTime($file)).TotalMinutes -gt $MaxAgeMinutes) { [IO.File]::Delete($file) } } catch { }
    }
}

# --- Последняя активность ----------------------------------------------------
#
# Транскрипт ищется по одному индексу на все сессии, а не рекурсивным поиском
# на каждого агента: спящих агентов сотни, и поиск на каждого на каждом тике
# стоил бы процессора ровно там, где панель обязана его экономить. Индекс —
# один неглубокий обход ~/.claude/projects раз в 10 минут.
$script:transcriptIndex = $null

function Get-TranscriptIndex([string]$ProjectsRoot, [datetime]$Now, [int]$TtlMinutes = 10) {
    if ($script:transcriptIndex -and $script:transcriptIndex.Root -eq $ProjectsRoot -and
        ($Now - $script:transcriptIndex.BuiltAt).TotalMinutes -lt $TtlMinutes) { return $script:transcriptIndex.Paths }
    $paths = @{}
    if (Test-Path -LiteralPath $ProjectsRoot) {
        foreach ($dir in [IO.Directory]::GetDirectories($ProjectsRoot)) {
            foreach ($file in [IO.Directory]::GetFiles($dir, '*.jsonl')) {
                $paths[[IO.Path]::GetFileNameWithoutExtension($file).ToLowerInvariant()] = $file
            }
        }
    }
    $script:transcriptIndex = [pscustomobject]@{ Root = $ProjectsRoot; BuiltAt = $Now; Paths = $paths }
    return $paths
}

function Get-ClaudeLastActivity([string]$Dir, [string]$ProjectsRoot, [datetime]$Now) {
    $sessionFile = Join-Path $Dir 'session.id'
    if (-not [IO.File]::Exists($sessionFile)) { return $null }
    $sessionId = ([IO.File]::ReadAllText($sessionFile)).Trim().ToLowerInvariant()
    if ($sessionId -notmatch '^[0-9a-f-]{36}$') { return $null }
    $path = (Get-TranscriptIndex $ProjectsRoot $Now)[$sessionId]
    if (-not $path -or -not [IO.File]::Exists($path)) { return $null }
    return (Get-TranscriptLastMessageTime $path)
}

# Время последнего сообщения разговора — из самого транскрипта, а не по дате
# изменения файла. Дату файла сдвигает не только разговор: копия профиля на
# другой компьютер, подъём сессии, служебные записи. Владелец видел «17 дн назад»
# у агента, которому не писал месяцами (23.11.2026). Берётся последняя запись
# user/assistant с её timestamp; читается только хвост файла, ответ кэшируется по
# размеру и дате файла — цикл панели не перечитывает транскрипт без нужды.
# Не нашлось (другой формат, огромная последняя запись) — дата файла, как раньше.
$script:transcriptLastMessage = @{}
function Get-TranscriptLastMessageTime([string]$Path) {
    $info = [IO.FileInfo]::new($Path)
    if (-not $info.Exists) { return $null }
    $stamp = [string]$info.Length + '|' + [string]$info.LastWriteTimeUtc.Ticks
    $cached = $script:transcriptLastMessage[$Path]
    if ($cached -and $cached.Stamp -eq $stamp) { return $cached.Value }
    $value = $null
    foreach ($tail in @(262144, 4194304)) {
        $value = Read-TranscriptTailTimestamp $Path $tail
        if ($value -or $info.Length -le $tail) { break }
    }
    if (-not $value) { $value = $info.LastWriteTime }
    $script:transcriptLastMessage[$Path] = @{ Stamp = $stamp; Value = $value }
    return $value
}

function Read-TranscriptTailTimestamp([string]$Path, [int]$TailBytes) {
    try {
        $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
        try {
            $start = [Math]::Max([long]0, $stream.Length - $TailBytes)
            [void]$stream.Seek($start, [IO.SeekOrigin]::Begin)
            $buffer = New-Object byte[] ([int]($stream.Length - $start))
            $read = 0
            while ($read -lt $buffer.Length) {
                $n = $stream.Read($buffer, $read, $buffer.Length - $read)
                if ($n -le 0) { break }
                $read += $n
            }
        }
        finally { $stream.Dispose() }
        $lines = [Text.Encoding]::UTF8.GetString($buffer, 0, $read) -split "`n"
        for ($i = $lines.Count - 1; $i -ge 0; $i--) {
            $line = $lines[$i]
            if ($line -notmatch '"type"\s*:\s*"(user|assistant)"') { continue }
            if ($line -match '"timestamp"\s*:\s*"([^"]+)"') {
                $parsed = [datetime]::MinValue
                $styles = [Globalization.DateTimeStyles]::AdjustToUniversal -bor [Globalization.DateTimeStyles]::AssumeUniversal
                if ([datetime]::TryParse($matches[1], [Globalization.CultureInfo]::InvariantCulture, $styles, [ref]$parsed)) {
                    return $parsed.ToLocalTime()
                }
            }
        }
    }
    catch { }
    return $null
}

function Get-NewestFileTime([string[]]$Paths) {
    $newest = $null
    foreach ($path in $Paths) {
        if (-not $path -or -not [IO.File]::Exists($path)) { continue }
        $time = [IO.File]::GetLastWriteTime($path)
        if (-not $newest -or $time -gt $newest) { $newest = $time }
    }
    return $newest
}

# «Без канала» — только если канал пропал не на миг. Канал Claude-агента —
# процесс плагина, записанный в bot.pid; при переподключении плагина (Claude Code
# перезапускает его сам) и в первые секунды после старта сессии его на мгновение
# нет, и тревога «без канала» мигала на входящем сообщении (владелец, 23.11.2026).
# Возвращает $true, когда канала нет дольше выдержки; до того строка показывает
# обычное «работает / простаивает». Живой канал сбрасывает отсчёт.
function Test-ChannelLossConfirmed([hashtable]$LostSince, [string]$Key, [bool]$ChannelAlive, [datetime]$Now, [int]$GraceSeconds = 30) {
    if ($ChannelAlive) { $LostSince.Remove($Key); return $false }
    if (-not $LostSince.ContainsKey($Key)) { $LostSince[$Key] = $Now }
    return ((($Now - $LostSince[$Key]).TotalSeconds) -ge $GraceSeconds)
}
