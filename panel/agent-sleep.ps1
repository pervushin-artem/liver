# Сон и пробуждение агентов (запрос оператора 02.09.2026).
#
# Задача: поднятый, но молчащий агент не должен занимать память. Замер показал,
# что простаивающий стоит столько же, сколько работающий (~640 МБ), поэтому
# «держать про запас» дорого. Отсюда режим сна: агент выключен полностью, а
# панель следит за его ботом и поднимает агента, когда оператор ему пишет.
#
# ГЛАВНОЕ ОГРАНИЧЕНИЕ, из которого следует вся конструкция: у одного токена
# Telegram может быть ровно один потребитель getUpdates. Поэтому панель НЕ имеет
# права опрашивать бота через getUpdates — этим она (1) отобрала бы канал у
# работающего агента (409 Conflict) и (2) подтвердила бы очередь, то есть съела
# бы то самое сообщение, ради которого агента будят. Вместо этого берётся
# getWebhookInfo: он только читает, ни с кем не конфликтует, возвращает
# pending_update_count и отвечает за 60-270 мс (замер 02.09.2026).
#
# Реакции и правки ждут в той же очереди, но будить ради них нельзя: подъём сессии
# Claude — платный ход модели, и каждый 👍 спящему агенту стоил бы его. Поэтому, когда
# у СПЯЩЕГО что-то ждёт, содержимое смотрит Get-QueuePeekUrl — getUpdates БЕЗ offset.
# Подтверждает очередь только offset, так что ничего не теряется, а отбирать канал не у
# кого: агент выключен. Любая неясность (сбой, 409, полная страница) — будить, как раньше.
#
# Здесь только функции и никаких действий: модуль подключается тестом.

. (Join-Path $PSScriptRoot 'i18n.ps1')
. (Join-Path $PSScriptRoot 'state-since.ps1')
# Каталоги модулей PowerShell 7 из PSModulePath — прочь до первого ConvertTo-SecureString (panel\desktop-modules.ps1).
. (Join-Path $PSScriptRoot 'desktop-modules.ps1')
#
# Действия при загрузке — подключение сборки HttpClient и TLS 1.2 (и выше — чистка
# PSModulePath от каталогов PowerShell 7, см. desktop-modules.ps1).
# Сборка подключается здесь, а не в панели: тот, кто пользуется Start-TelegramProbe,
# обязан получить рабочий тип, и тест не должен зависеть от того, что панель
# случайно подгрузила сборку раньше.
Add-Type -AssemblyName System.Net.Http -ErrorAction SilentlyContinue
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# Токен бота. Строка .env — по правилу плагина Telegram (server.ts, /^(\w+)=(.*)$/): имя с начала строки и
# «=» без пробелов; «TELEGRAM_BOT_TOKEN = x» плагин не видит, и панель тоже (так же hasBotToken в
# console-core\envfile.mjs). У агентов Claude он лежит открытым в .env каталога состояния, у
# Codex — зашифрованным DPAPI на пользователя (обычный SecureString). Пустая
# строка означает «токена нет», и это не ошибка: такой агент просто не умеет
# спать (см. Test-CanSleep).
function Read-AgentBotToken([string]$AgentDir) {
    if (-not $AgentDir) { return '' }

    $envFile = Join-Path $AgentDir '.env'
    if (Test-Path -LiteralPath $envFile) {
        foreach ($line in @((Get-Content -LiteralPath $envFile -Raw -ErrorAction SilentlyContinue) -split "`r?`n")) {
            if ($line -cmatch '^TELEGRAM_BOT_TOKEN=(\S+)') { return $matches[1] }
        }
    }

    $dpapiFile = Join-Path $AgentDir 'token.dpapi'
    if (Test-Path -LiteralPath $dpapiFile) {
        try {
            $secure = (Get-Content -LiteralPath $dpapiFile -Raw).Trim() | ConvertTo-SecureString
            $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
            try { return [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr) }
            finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
        }
        catch { return '' }
    }

    return ''
}

# Адрес пробы. Метод зашит намеренно и проверяется РАВЕНСТВОМ: подмена его на
# getUpdates — самая дорогая ошибка этой подсистемы, потому что она не падает, а
# тихо съедает сообщение оператора и отбирает канал у работающего агента.
function Get-PendingProbeUrl([string]$Token) {
    if (-not $Token) { return '' }
    return ('https://api.telegram.org/bot{0}/getWebhookInfo' -f $Token)
}

# Просмотр очереди спящего агента. offset здесь недопустим: он подтвердил бы очередь.
function Get-QueuePeekUrl([string]$Token) {
    if (-not $Token) { return '' }
    return ('https://api.telegram.org/bot{0}/getUpdates?timeout=0&limit=100' -f $Token)
}

# Ждут только реакции и правки. Не разобрали или страница полная — $false, то есть будить.
function Test-OnlyQuietUpdates([string]$Json) {
    try {
        $parsed = $Json | ConvertFrom-Json
        if (-not $parsed.ok) { return $false }
        $waiting = @($parsed.result)
        if ($waiting.Count -lt 1 -or $waiting.Count -ge 100) { return $false }
        foreach ($update in $waiting) {
            if (-not $update -or -not ($update.edited_message -or $update.message_reaction)) { return $false }
        }
        return $true
    }
    catch { return $false }
}

# Токен обязан исчезнуть из любого текста, который может попасть на экран или в
# лог: сообщение об ошибке HTTP содержит полный адрес запроса вместе с токеном.
function Hide-BotToken([string]$Text) {
    if (-not $Text) { return $Text }
    return ([regex]::Replace($Text, 'bot\d+:[A-Za-z0-9_\-]+', 'bot<токен скрыт>'))
}

# Кого вообще можно усыплять.
#
# Отдельно про агента БЕЗ токена: его усыплять нельзя никогда. Разбудить его
# нечем — панель следит за ботом, а бота у него нет, — и он остался бы выключен
# навсегда, причём молча. Это не осторожность, а единственный необратимый исход
# во всей подсистеме.
function Test-CanSleep($Row, [string]$Token) {
    if (-not $Token) { return $false }
    # Статусы-аномалии (ДУБЛЬ, НУЖЕН ЛОГИН, СБОЙ API) оператор должен увидеть и
    # разобрать: усыпив их, панель спрячет проблему вместо того, чтобы показать.
    return ([string]$Row.StateCode -eq 'idle')
}

# $Timers — результат Get-ClaudeTimerCount/Get-CodexTimerCount (agent-timers.ps1).
# Агент со своим расписанием не усыпляется вовсе: у Claude задание живёт только в
# памяти сессии, и выключение агента не откладывает таймер, а уничтожает его.
function Test-ShouldAutoSleep($Row, [string]$Token, $IdleSince, $Now, [int]$IdleMinutes, $Timers) {
    if (-not (Test-CanSleep $Row $Token)) { return $false }
    if (-not (Test-TimersAllowSleep $Timers)) { return $false }
    if ($IdleMinutes -le 0) { return $false }
    if (-not $IdleSince) { return $false }
    return ((($Now - $IdleSince).TotalMinutes) -ge $IdleMinutes)
}

# Будить или нет по результату пробы.
#
# Задержка после запуска обязательна. pending_update_count остаётся больше нуля,
# пока проснувшийся агент не загрузится и не заберёт очередь сам (секунды), и без
# задержки следующая же проба подняла бы ВТОРОЙ экземпляр того же агента — а два
# потребителя одного токена дают 409 и статус ДУБЛЬ.
function Test-ShouldWake([int]$PendingCount, $LastLaunchAt, $Now, [int]$CooldownSeconds) {
    if ($PendingCount -le 0) { return $false }
    if ($LastLaunchAt -and ((($Now - $LastLaunchAt).TotalSeconds) -lt $CooldownSeconds)) { return $false }
    return $true
}

# Разбор ответа Telegram. Отличать «сообщений нет» от «спросить не удалось»
# обязательно: сетевой сбой, отданный как «нет сообщений», навсегда оставил бы
# агента спящим, и на экране это выглядело бы штатной работой.
function Read-PendingUpdateCount([string]$Json) {
    if (-not $Json) { return [pscustomobject]@{ Ok = $false; Count = 0; Error = (Get-PanelText 'ps.sleep.probe.empty') } }
    try { $parsed = $Json | ConvertFrom-Json }
    catch { return [pscustomobject]@{ Ok = $false; Count = 0; Error = (Get-PanelText 'ps.sleep.probe.unparsed') } }

    if (-not $parsed.ok) {
        $reason = $(if ($parsed.description) { [string]$parsed.description } else { Get-PanelText 'ps.sleep.probe.refused' })
        return [pscustomobject]@{ Ok = $false; Count = 0; Error = (Hide-BotToken $reason) }
    }
    return [pscustomobject]@{ Ok = $true; Count = [int]$parsed.result.pending_update_count; Error = '' }
}

# Фоновая работа агента. Агент запускает долгую команду в фоне (рендер, расшифровку)
# и заканчивает ход в ожидании уведомления о её завершении — по транскрипту он
# «простаивает». Усыпить его в этот момент значит убить и фоновую команду, и
# уведомление: работа обрывается посреди, а агент молчит до следующего сообщения
# человека (06–09.11.2026, монтаж серии стоял с 4:02 до 7:40).
#
# Признак — живые потомки процесса агента, которые выполняют работу: оболочки
# (фоновые команды Bash и PowerShell запускаются через них), python, ffmpeg.
# Каналы и MCP-серверы (bun, node) — служебные и работой не считаются.
$script:BackgroundWorkProcessNames = @(
    'bash.exe', 'sh.exe', 'powershell.exe', 'pwsh.exe', 'cmd.exe',
    'python.exe', 'pythonw.exe', 'py.exe', 'ffmpeg.exe', 'ffprobe.exe'
)
# Службы панели внутри агента: живут всю сессию и работой не считаются (их ветка — тоже).
# Тот же список — SERVICE в console-core/platform/processes.mjs; WORK там же включает
# весь список выше (и оболочки Linux и macOS), а обход там ещё отсекает сирот по времени старта.
$script:BackgroundServicePattern = '(timer-listener|computer-mcp)\.mjs'

function Get-BackgroundWorkProcesses([int]$ProcessId, [hashtable]$Table) {
    if ($ProcessId -le 0 -or -not $Table) { return @() }
    $children = @{}
    foreach ($proc in $Table.Values) {
        $parent = [int]$proc.ParentProcessId
        if (-not $children.ContainsKey($parent)) { $children[$parent] = New-Object System.Collections.ArrayList }
        [void]$children[$parent].Add($proc)
    }
    $found = @()
    $queue = New-Object System.Collections.Queue
    $queue.Enqueue($ProcessId)
    $seen = @{ $ProcessId = $true }
    while ($queue.Count -gt 0) {
        $current = $queue.Dequeue()
        if (-not $children.ContainsKey($current)) { continue }
        foreach ($child in $children[$current]) {
            $id = [int]$child.ProcessId
            if ($seen.ContainsKey($id)) { continue }
            $seen[$id] = $true
            # Слушатель таймеров панели (хук asyncRewake: bash -c "node timer-listener.mjs")
            # живёт всю сессию — это служба, а не работа. Считать его работой значило, что
            # агент Claude не засыпал никогда (19.12.2026: простаивали сутками).
            # Так же служба — сервер управления компьютером (computer-mcp.mjs) со своим
            # помощником PowerShell: он живёт всю сессию после первого действия с экраном.
            # Его ветка пропускается целиком.
            if ([string]$child.CommandLine -match $script:BackgroundServicePattern) { continue }
            if ($script:BackgroundWorkProcessNames -contains ([string]$child.Name).ToLowerInvariant()) { $found += $child }
            $queue.Enqueue($id)
        }
    }
    return $found
}

# --- Автомат сна --------------------------------------------------------------
#
# Вынесен сюда из launch-all.ps1 по той же причине, что и разбор транскрипта:
# launch-all.ps1 при подключении ПОДНИМАЕТ агентов, и в тест его не взять. А
# проверять этот автомат обязательно: его отказ молчаливый. Если он перестанет
# будить, панель будет показывать ровный ряд «спит», и оператор узнает об этом
# только по тому, что агент не ответил.
#
# Побочные действия отданы наружу через $Actions, поэтому в тесте они
# подменяются заглушками и видно, что именно автомат вызвал.

function New-SleepState {
    return @{
        IdleSince   = @{}   # каталог -> когда начался простой
        LastLaunchAt = @{}  # каталог -> когда мы его подняли (выдержка от дублей)
        Timers      = @{}   # каталог -> что известно про его расписания
        Probes      = @{}   # каталог -> незавершённый запрос к Telegram
        NextProbeAt = @{}   # каталог -> когда можно спрашивать снова
        Failed      = @{}   # каталог -> пробы не удаются дольше выдержки (виден «спит·сбой»)
        FailingSince = @{}  # каталог -> с какого момента пробы подряд не удаются
        Backdated   = @{}   # каталог -> запуск процесса, чьё прошлое уже взято в отсчёт простоя
    }
}

# Один неудачный запрос — ещё не сбой. После сна компьютера или на секундном
# обрыве связи первые пробы проваливаются у всех спящих разом, и через 10 с всё
# снова в порядке; тревога «спит·сбой» на этом мигала у всего флота (владелец,
# 23.11.2026). Поэтому сбой засчитывается, только если пробы не удаются подряд
# дольше выдержки. Агент при этом не теряется: выдержка — полминуты, а
# настоящий сбой (неверный токен, нет сети) держится и после неё.
function Register-SleepProbeFailure($State, [string]$Dir, $Now, $Config) {
    if (-not $State.FailingSince.ContainsKey($Dir)) { $State.FailingSince[$Dir] = $Now }
    $grace = $(if ($Config.ContainsKey('FailGraceSeconds')) { [int]$Config.FailGraceSeconds } else { 30 })
    if ((($Now - $State.FailingSince[$Dir]).TotalSeconds) -lt $grace) { return $false }
    $first = -not $State.Failed[$Dir]
    $State.Failed[$Dir] = $true
    return $first
}

function Get-FloodBackoffSeconds($Config) {
    if ($Config -and $Config.ContainsKey('FloodBackoffSeconds')) { return [int]$Config.FloodBackoffSeconds }
    return 60
}

function Clear-SleepProbeFailure($State, [string]$Dir) {
    $State.Failed.Remove($Dir)
    $State.FailingSince.Remove($Dir)
}

function Update-SleepState($State, [object[]]$Rows, $Now, $Config, $Actions) {
    $notice = ''
    if (-not $State.ContainsKey('FailingSince')) { $State.FailingSince = @{} }
    if (-not $State.ContainsKey('Backdated')) { $State.Backdated = @{} }

    foreach ($row in $Rows) {
        $dir = [string]$row.Dir
        if (-not $dir) { continue }
        $alive = [bool](& $Actions.IsAlive $row)

        if ($alive) {
            # Живой агент сам держит канал. Спрашивать Telegram за него нельзя ни
            # при каких условиях: второй потребитель одного токена рвёт опрос
            # первому (409), то есть проба сломала бы работающего агента.
            $State.Probes.Remove($dir)
            Clear-SleepProbeFailure $State $dir

            if ([string]$row.StateCode -eq 'idle') {
                # Начало простоя — по самому агенту (последний ход или сообщение, не раньше
                # запуска его процесса), а не по первому взгляду панели: иначе каждый
                # перезапуск панели заново давал простаивающим сутками ещё полчаса
                # (29.12.2026). Не известно — с этого тика, как прежде.
                # Прошлое — один раз на процесс: отсчёт, начатый заново (мягкая остановка ещё
                # идёт, фоновая работа), — с этого тика, иначе просьба уснуть повторялась бы.
                if (-not $State.IdleSince.ContainsKey($dir)) {
                    $known = $null
                    if (-not $State.Backdated.ContainsKey($dir) -or $State.Backdated[$dir] -ne $row.ProcessStartedAt) {
                        $known = Get-AgentIdleStart $row.LastActivity $row.ProcessStartedAt $Now
                        if ($known) { $State.Backdated[$dir] = $row.ProcessStartedAt }
                    }
                    $State.IdleSince[$dir] = $(if ($known) { $known } else { $Now })
                }
            }
            else { $State.IdleSince.Remove($dir) }

            # Поднят до смены кода агентов (console-core\agent-code.mjs) — спит после
            # короткого простоя и на следующее сообщение поднимается уже с новым кодом.
            $idleMinutes = [int]$Config.IdleMinutes
            if ($row.PSObject.Properties['Outdated'] -and $row.Outdated -and $Config.ContainsKey('OutdatedIdleMinutes') -and [int]$Config.OutdatedIdleMinutes -gt 0) {
                $idleMinutes = [Math]::Min($idleMinutes, [int]$Config.OutdatedIdleMinutes)
            }

            $token = [string](& $Actions.GetToken $dir)
            # Таймеры спрашиваем только у кандидата на сон: разбор транскрипта
            # стоит заметно дороже остального тика, а простаивает агент редко.
            #
            # Ответ кэшируется: разбор транскрипта стоит до 1,2 с на файле в
            # 244 МБ, а условие «пора спать» истинно на КАЖДОМ тике цикла.
            # Без кэша панель замерла бы намертво, причём тем сильнее, чем
            # дольше живёт агент.
            $timers = $null
            if ((Test-CanSleep $row $token) -and $State.IdleSince[$dir] -and
                ((($Now - $State.IdleSince[$dir]).TotalMinutes) -ge $idleMinutes)) {
                $cached = $State.Timers[$dir]
                if ($cached -and ((($Now - $cached.At).TotalMinutes) -lt $Config.TimersTtlMinutes)) {
                    $timers = $cached.Value
                }
                else {
                    $timers = & $Actions.GetTimers $row
                    $State.Timers[$dir] = @{ Value = $timers; At = $Now }
                }
            }
            if (Test-ShouldAutoSleep $row $token $State.IdleSince[$dir] $Now $idleMinutes $timers) {
                # Идёт фоновая работа — агент не простаивает, а ждёт её: не трогаем,
                # отсчёт простоя начнётся заново, когда работа кончится.
                if ($Actions.ContainsKey('HasBackgroundWork') -and (& $Actions.HasBackgroundWork $row)) {
                    $State.IdleSince[$dir] = $Now
                    continue
                }
                # Принятая, но не начатая работа (очередь чата, письмо таймера, срок расписания
                # Codex) — о ней Telegram усыплённому уже не скажет: не усыплять, как служба
                # Linux и macOS (putToSleep). Отсчёт простоя — заново.
                if ($Actions.ContainsKey('HasPendingWork') -and (& $Actions.HasPendingWork $row)) {
                    $State.IdleSince[$dir] = $Now
                    continue
                }
                & $Actions.StopAgent $row
                $State.IdleSince.Remove($dir)
                $State.NextProbeAt[$dir] = $Now.AddSeconds($Config.ProbeSeconds)
                $notice = Get-PanelText 'ps.notice.sleep.asleep' @{ bot = $row.Бот; minutes = $idleMinutes }
            }
            continue
        }

        $State.IdleSince.Remove($dir)

        if ($State.Probes.ContainsKey($dir)) {
            $answer = & $Actions.PollProbe $State.Probes[$dir]
            if (-not $answer.Done) { continue }

            $State.Probes.Remove($dir)
            $State.NextProbeAt[$dir] = $Now.AddSeconds($Config.ProbeSeconds)

            if (-not $answer.Ok) {
                # 429: Telegram просит подождать (обычно около 30 с), и каждый запрос
                # раньше срока продлевает запрет. Проба раз в 10 с держала новый бот
                # в запрете бесконечно (24.11.2026), поэтому после 429 — пауза.
                if ([string]$answer.Error -match '\b429\b|Too Many Requests') {
                    $State.NextProbeAt[$dir] = $Now.AddSeconds([Math]::Max([int]$Config.ProbeSeconds, (Get-FloodBackoffSeconds $Config)))
                }
                # Молчание тут было бы худшим исходом: спящий агент, которого не
                # удаётся спросить, внешне неотличим от обычного спящего и не
                # проснётся никогда. Поэтому затянувшийся отказ помечается и виден
                # в статусе (Register-SleepProbeFailure — почему не с первого раза).
                if (Register-SleepProbeFailure $State $dir $Now $Config) { $notice = Get-PanelText 'ps.notice.sleep.probe_failed' @{ bot = $row.Бот; error = $answer.Error } }
                continue
            }
            Clear-SleepProbeFailure $State $dir

            if (Test-ShouldWake $answer.Count $State.LastLaunchAt[$dir] $Now $Config.Cooldown) {
                $State.LastLaunchAt[$dir] = $Now
                $started = & $Actions.StartAgent $row
                if ($started -is [bool] -and -not $started) {
                    # Прежний лаунчер ещё убирает: сообщение ждёт в Telegram, следующая проба — новая попытка.
                    $State.LastLaunchAt.Remove($dir)
                    continue
                }
                $notice = Get-PanelText 'ps.notice.sleep.waking' @{ bot = $row.Бот }
            }
            continue
        }

        if ($State.Probes.Count -ge $Config.MaxProbes) { continue }
        if ($State.NextProbeAt.ContainsKey($dir) -and $Now -lt $State.NextProbeAt[$dir]) { continue }

        $token = [string](& $Actions.GetToken $dir)
        if (-not $token) { continue }
        $handle = & $Actions.StartProbe $token
        if ($handle) { $State.Probes[$dir] = $handle }
        else {
            [void](Register-SleepProbeFailure $State $dir $Now $Config)
            $State.NextProbeAt[$dir] = $Now.AddSeconds($Config.ProbeSeconds)
        }
    }

    return $notice
}

# --- Настоящий запрос к Telegram ----------------------------------------------
#
# Живёт здесь, а не в панели, чтобы тест проверял ТОТ ЖЕ код, который работает у
# оператора, а не его копию рядом. Копия расходится с оригиналом молча, и тест
# на копию тем вреднее, чем добросовестнее написан.
#
# Запрос асинхронный: панель — однопоточный цикл с тиком в доли секунды, и синхронный вызов
# (60-270 мс, а при обрыве связи до 15 с) заморозил бы клавиши ровно настолько.
function Start-TelegramProbe($HttpClient, [string]$Token) {
    if (-not $HttpClient -or -not $Token) { return $null }
    try {
        # GetNewClosure теряет функции модуля, поэтому адрес просмотра считается здесь.
        $peekUrl = Get-QueuePeekUrl $Token
        return @{
            Task = $HttpClient.GetStringAsync((Get-PendingProbeUrl $Token))
            StartPeek = { $HttpClient.GetStringAsync($peekUrl) }.GetNewClosure()
        }
    }
    catch { return $null }
}

function Read-TelegramProbe($Handle) {
    if (-not $Handle -or -not $Handle.Task) { return @{ Done = $true; Ok = $false; Count = 0; Error = (Get-PanelText 'ps.sleep.probe.not_created') } }
    # Второй шаг: что именно ждёт. Не вышло посмотреть — будим по счётчику.
    if ($Handle.Peek) {
        if (-not $Handle.Peek.IsCompleted) { return @{ Done = $false } }
        $quiet = $Handle.Peek.Status -eq 'RanToCompletion' -and (Test-OnlyQuietUpdates ([string]$Handle.Peek.Result))
        return @{ Done = $true; Ok = $true; Count = $(if ($quiet) { 0 } else { $Handle.Waiting }); Error = '' }
    }
    if (-not $Handle.Task.IsCompleted) { return @{ Done = $false } }

    if ($Handle.Task.Status -eq 'RanToCompletion') {
        $parsed = Read-PendingUpdateCount ([string]$Handle.Task.Result)
        if ($parsed.Ok -and $parsed.Count -gt 0 -and $Handle.StartPeek) {
            $Handle.Waiting = $parsed.Count
            try { $Handle.Peek = & $Handle.StartPeek } catch { $Handle.Peek = $null }
            if ($Handle.Peek) { return @{ Done = $false } }
        }
        return @{ Done = $true; Ok = $parsed.Ok; Count = $parsed.Count; Error = $parsed.Error }
    }

    # Отказ HTTP (401 на неверном токене, обрыв связи) цитирует адрес запроса
    # целиком — вместе с токеном, поэтому причина всегда проходит через сокрытие.
    #
    # Exception у завершённой задачи МОЖЕТ быть пустым: у отменённой задачи его
    # нет вовсе. Обращение к методу пустого значения роняло не пробу, а ВСЮ
    # панель — оператор увидел это 03.09.2026: таблица нарисовалась, следом
    # ошибка, и пульт закрылся. Управление флотом не должно падать из-за неудачи
    # одного сетевого запроса.
    $reason = Get-PanelText 'ps.sleep.probe.failed'
    try {
        $failure = $Handle.Task.Exception
        if ($failure) { $reason = [string]$failure.GetBaseException().Message }
        elseif ($Handle.Task.Status) { $reason = Get-PanelText 'ps.sleep.probe.aborted' @{ status = [string]$Handle.Task.Status } }
    }
    catch { $reason = Get-PanelText 'ps.sleep.probe.failed_unknown' }
    return @{ Done = $true; Ok = $false; Count = 0; Error = (Hide-BotToken $reason) }
}

# --- Кого поднимать при запуске панели ----------------------------------------
#
# Вопрос оператора 03.09.2026: «когда я запускаю панель, агенты все запускаются,
# а потом спустя полчаса уходят в спящий режим. Если у меня будет 100-150
# агентов, компьютер просто умрёт».
#
# Он прав. Засыпание по простою наступает через полчаса, а машина кончается в
# первые секунды: 150 агентов — это порядка 90 ГБ при 31,8 ГБ физической памяти.
# Отложенное лечение не спасает от мгновенной смерти.
#
# Поэтому при включённом сне панель НЕ поднимает никого: агенты остаются спящими
# и встают по сообщению или к сроку задания. Это тот же принцип, что и везде в
# подсистеме, — платить памятью только за то, что происходит сейчас.
#
# При выключенном сне сохраняется прежнее поведение (поднять всех), но с
# ограничением сверху: без него выключенный сон при полутора сотнях агентов
# по-прежнему убивал бы машину, просто молча.
function Select-StartupLaunchSet($Agents, [bool]$SleepEnabled, [int]$Limit) {
    # Служба (агент-секретарь) поднимается ВСЕГДА и в экономию сна не входит: она
    # не «ждёт задачи», а слушает чужие сообщения, и уснувшая служба их просто не
    # услышит. Стоит она при этом мало — один процесс на всех собеседников.
    $always = @($Agents | Where-Object { $_.AlwaysOn })
    $rest = @($Agents | Where-Object { -not $_.AlwaysOn })

    if ($SleepEnabled) { return $always }
    if ($Limit -le 0 -or $rest.Count -le $Limit) { return @($always + $rest) }
    return @($always + @($rest[0..($Limit - 1)]))
}

# Что сказать оператору про непонятое им поведение. Молчание тут хуже строки на
# экране: человек, не увидевший ни одной поднятой вкладки, решит, что панель
# сломалась.
function Get-StartupLaunchNotice([int]$Total, [int]$Raised, [bool]$SleepEnabled, [int]$Limit) {
    if ($SleepEnabled) {
        return (Get-PanelText 'ps.startup.sleep_on' @{ count = $Total })
    }
    if ($Raised -lt $Total) {
        return (Get-PanelText 'ps.startup.sleep_off_limit' @{ raised = $Raised; total = $Total })
    }
    return ''
}
