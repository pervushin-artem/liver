# Таймеры панели в консольной панели: обзор, управление и две обязанности, которые
# может выполнить только она.
#
# Хранилище и расписание — в console-core\timers.mjs (Node). Здесь PowerShell только
# ЗОВЁТ его командную строку: второй разбор расписаний на PowerShell разошёлся бы с
# первым молча. JSON туда и обратно идёт файлами (--input / --json-out): Windows
# PowerShell 5.1 пропускает аргументы и вывод внешней программы через ANSI-кодировку,
# и кириллица в тексте задания превратилась бы в мусор.
#
# Что может только консольная панель:
#   1. ПОДНЯТЬ агента к сроку таймера (просьба «start» от планировщика) — запуск
#      агентов здесь, потому что только эта панель надёжно узнаёт живую сессию;
#   2. ДОСТАВИТЬ событие сессии, у которой нет слушателя (поднята до таймеров), — тем
#      же вводом в консоль, что и будильник (wake-agent.ps1), и только простаивающей.
#
# Решение «что делать» — Resolve-PanelTimerActions, без побочных действий (его
# проверяет тест); исполнение — в supervisor-timers.ps1.

. (Join-Path $PSScriptRoot 'i18n.ps1')

$script:panelTimersCli = Join-Path (Split-Path $PSScriptRoot -Parent) 'console-core\timers.mjs'

function Invoke-TimersCli([string[]]$Arguments, $InputObject = $null) {
    $out = Join-Path ([IO.Path]::GetTempPath()) ("panel-timers-out-{0}.json" -f [guid]::NewGuid().ToString('N'))
    $in = $null
    $argv = @($script:panelTimersCli) + @($Arguments) + @('--json-out', $out)
    try {
        if ($null -ne $InputObject) {
            $in = Join-Path ([IO.Path]::GetTempPath()) ("panel-timers-in-{0}.json" -f [guid]::NewGuid().ToString('N'))
            [IO.File]::WriteAllText($in, (ConvertTo-Json -InputObject $InputObject -Depth 8 -Compress), (New-Object Text.UTF8Encoding $false))
            $argv += @('--input', $in)
        }
        # Агентская переменная, унаследованная панелью (её подняли из сессии агента),
        # сузила бы панель до таймеров одного агента — снимаем её для вызова.
        $savedAgent = $env:AGENT_CONSOLE_AGENT_ID
        $env:AGENT_CONSOLE_AGENT_ID = $null
        # 'Continue' на время вызова: при 'Stop' Windows PowerShell 5.1 превращает
        # первую строку stderr внешней программы в исключение, раскодированное
        # кодовой страницей консоли, — и вместо понятной ошибки ядра из --json-out
        # приходит кракозябра (поймано прогоном теста из консоли не в UTF-8).
        $savedPreference = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try { $null = & node @argv 2>$null } finally { $env:AGENT_CONSOLE_AGENT_ID = $savedAgent; $ErrorActionPreference = $savedPreference }
        if (-not (Test-Path -LiteralPath $out)) { throw (Get-PanelText 'ps.timers.no_node') }
        $result = [IO.File]::ReadAllText($out, [Text.Encoding]::UTF8) | ConvertFrom-Json
        if ($result.error) { throw [string]$result.error }
        return $result
    }
    finally {
        Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue
        if ($in) { Remove-Item -LiteralPath $in -Force -ErrorAction SilentlyContinue }
    }
}

# id агента из строки таблицы: имя каталога состояния (Claude) или каталога агента (Codex).
function Get-RowAgentId($Row) {
    if (-not $Row -or -not $Row.Dir) { return '' }
    return (Split-Path ([string]$Row.Dir) -Leaf)
}

# Возможности движка строки (console-core\engines.json): таймеры есть у всех движков таблицы.
if (-not (Get-Command Get-RowEngine -ErrorAction SilentlyContinue)) { . (Join-Path $PSScriptRoot 'engines.ps1') }
function Test-RowSupportsTimers($Row) { return ($null -ne (Get-RowEngine $Row)) }

# Решение по ответу panel-sync. Возвращает действия, ничего не исполняя.
#   start  — поднять агента (Row);
#   clear  — снять просьбу поднять (агент уже жив, выключен или неизвестен);
#   inject — ввести событие в консоль простаивающей сессии (Row, Prompt, Events);
#   mark   — события уже набраны, а отметка «доставлено» не записана (Events).
function Resolve-PanelTimerActions($Sync, [object[]]$Rows, [scriptblock]$IsAlive) {
    $byId = @{}
    foreach ($row in @($Rows)) { $id = Get-RowAgentId $row; if ($id) { $byId[$id] = $row } }
    $actions = @()

    foreach ($request in @($Sync.startRequests)) {
        $agent = [string]$request.agent
        $row = $byId[$agent]
        if (-not $row -or $row.Disabled) { $actions += [pscustomobject]@{ Kind = 'clear'; Agent = $agent; Row = $row; Reason = 'нет такого агента в панели или он выключен' }; continue }
        if (& $IsAlive $row) { $actions += [pscustomobject]@{ Kind = 'clear'; Agent = $agent; Row = $row; Reason = 'уже запущен' }; continue }
        $actions += [pscustomobject]@{ Kind = 'start'; Agent = $agent; Row = $row }
    }

    foreach ($stale in @($Sync.stale)) {
        $row = $byId[[string]$stale.agent]
        # Уже набранные события (квитанция в самом событии, timers.mjs claimConsole) — только
        # отметить доставленными, в каком бы состоянии агент ни был: второй раз не набираются.
        $typed = @(@($stale.typed) | Where-Object { $_ })
        if ($typed.Count -gt 0) { $actions += [pscustomobject]@{ Kind = 'mark'; Agent = [string]$stale.agent; Row = $row; Events = $typed } }
        if (@(@($stale.eventIds) | Where-Object { $_ }).Count -eq 0) { continue }
        # Ввод в консоль — только движку с очередью ящика панели (timerInbox): у Claude.
        $engine = Get-RowEngine $row
        if (-not $engine -or -not $engine.timerInbox) { continue }
        if (-not (& $IsAlive $row)) { continue }
        # Занятому агенту в консоль не вводим: строка смешалась бы с его ходом.
        if ([string]$row.StateCode -ne 'idle') { continue }
        $actions += [pscustomobject]@{ Kind = 'inject'; Agent = [string]$stale.agent; Row = $row; Prompt = [string]$stale.prompt; Events = @($stale.eventIds) }
    }
    return $actions
}

function Format-TimerMoment([string]$Iso) {
    if (-not $Iso) { return '—' }
    try { return ([DateTime]::Parse($Iso)).ToLocalTime().ToString('dd.MM HH:mm') } catch { return '—' }
}

# Состояние таймера: код (on / paused / finished) — для решений, подпись — для экрана.
function Get-TimerStateCode($Timer) {
    if (-not $Timer.enabled) { return 'paused' }
    if ($Timer.lastResult -and $Timer.lastResult.status -eq 'finished') { return 'finished' }
    return 'on'
}

function Get-TimerStateLabel($Timer) { return (Get-PanelText ('ps.timers.state.' + (Get-TimerStateCode $Timer))) }

# Строка сводки под таблицей агентов.
function Get-PanelTimersLine($Sync) {
    if (-not $Sync) { return '' }
    $timers = @($Sync.timers)
    if ($timers.Count -eq 0) { return '' }
    $active = @($timers | Where-Object { (Get-TimerStateCode $_) -eq 'on' })
    $nearest = @($active | Sort-Object { [string]$_.nextFireAt })[0]
    $failed = @($timers | Where-Object { $_.lastResult -and $_.lastResult.status -eq 'failed' })
    $text = Get-PanelText 'ps.timers.line' @{ count = $timers.Count; active = $active.Count }
    if ($nearest) { $text += Get-PanelText 'ps.timers.line.nearest' @{ agent = $nearest.agent; title = $nearest.title; at = (Format-TimerMoment ([string]$nearest.nextFireAt)) } }
    if ($failed.Count -gt 0) { $text += Get-PanelText 'ps.timers.line.failed' @{ agents = (($failed | ForEach-Object { [string]$_.agent }) -join ', ') } }
    if (-not $Sync.daemon.alive) { $text += Get-PanelText 'ps.timers.line.no_daemon' }
    return ($text + (Get-PanelText 'ps.timers.line.end'))
}

# Коротко о таймерах одного агента — для строки уведомления и ответа веб-панели.
function Get-AgentTimersSummaryText([object[]]$Timers) {
    $timers = @($Timers | Where-Object { $_ })
    if ($timers.Count -eq 0) { return (Get-PanelText 'ps.timers.summary.none') }
    $active = @($timers | Where-Object { (Get-TimerStateCode $_) -eq 'on' })
    $text = Get-PanelText 'ps.timers.summary' @{ count = $timers.Count; active = $active.Count }
    $nearest = @($active | Sort-Object { [string]$_.nextFireAt })[0]
    if ($nearest) { $text += Get-PanelText 'ps.timers.summary.nearest' @{ title = $nearest.title; at = (Format-TimerMoment ([string]$nearest.nextFireAt)) } }
    $failed = @($timers | Where-Object { $_.lastResult -and $_.lastResult.status -eq 'failed' })
    if ($failed.Count -gt 0) { $text += Get-PanelText 'ps.timers.summary.failed' @{ count = $failed.Count } }
    return ($text + '.')
}

# --- ввод с клавиатуры для мастера таймера ---------------------------------------------

function Read-PanelLine([string]$Prompt, [string]$Current = '') {
    if ($Current) { Write-Host ("{0} [{1}]: " -f $Prompt, $Current) -NoNewline -ForegroundColor Yellow }
    else { Write-Host ("{0}: " -f $Prompt) -NoNewline -ForegroundColor Yellow }
    $value = [Console]::ReadLine()
    if ($null -eq $value) { return '' }
    return $value.Trim()
}

# «31.12.2026», «31.12.2026 18:00», «2026-12-31» → ISO; «-» — снять; пусто — оставить.
function ConvertTo-TimerUntil([string]$Text) {
    if (-not $Text) { return $null }
    if ($Text -eq '-') { return '' }
    $formats = @('dd.MM.yyyy', 'dd.MM.yyyy HH:mm', 'yyyy-MM-dd', 'yyyy-MM-dd HH:mm', 'yyyy-MM-ddTHH:mm')
    $parsed = [DateTime]::MinValue
    if ([DateTime]::TryParseExact($Text, [string[]]$formats, [Globalization.CultureInfo]::InvariantCulture, 'AssumeLocal', [ref]$parsed)) {
        return $parsed.ToUniversalTime().ToString('o')
    }
    throw (Get-PanelText 'ps.timers.bad_date' @{ text = $Text })
}

# Расписание из одной строки: «1h», «30m», «1d» — интервал; пять полей — cron.
function ConvertTo-TimerScheduleInput([string]$Text) {
    if (-not $Text) { return $null }
    $fields = @($Text -split '\s+' | Where-Object { $_ })
    if ($fields.Count -eq 5) { return @{ cron = $Text } }
    return @{ every = $Text }
}

function Read-TimerDraft($Existing) {
    $draft = @{}
    $title = Read-PanelLine (Get-PanelText 'ps.timers.field.title') $(if ($Existing) { [string]$Existing.title } else { '' })
    if ($title) { $draft.title = $title }
    Write-Host ('  ' + (Get-PanelText 'ps.timers.schedule_hint')) -ForegroundColor DarkGray
    $scheduleText = Read-PanelLine (Get-PanelText 'ps.timers.field.schedule') $(if ($Existing) { [string]$Existing.schedule } else { '' })
    $schedule = ConvertTo-TimerScheduleInput $scheduleText
    if ($schedule) { foreach ($k in $schedule.Keys) { $draft[$k] = $schedule[$k] } }
    elseif (-not $Existing) { throw (Get-PanelText 'ps.timers.schedule_required') }
    $prompt = Read-PanelLine (Get-PanelText 'ps.timers.field.prompt') $(if ($Existing) { ([string]$Existing.prompt -replace "`n", ' ⏎ ') } else { '' })
    if ($prompt) { $draft.prompt = $prompt }
    elseif (-not $Existing) { throw (Get-PanelText 'ps.timers.prompt_required') }
    $offline = Read-PanelLine (Get-PanelText 'ps.timers.field.offline') $(if ($Existing) { if ($Existing.whenOffline -eq 'start') { '2' } else { '1' } } else { '1' })
    if ($offline -eq '2') { $draft.whenOffline = 'start' } elseif ($offline -eq '1' -or (-not $Existing)) { $draft.whenOffline = 'skip' }
    $untilText = Read-PanelLine (Get-PanelText 'ps.timers.field.until') $(if ($Existing -and $Existing.until) { Format-TimerMoment ([string]$Existing.until) } else { '' })
    $until = ConvertTo-TimerUntil $untilText
    if ($null -ne $until) { $draft.until = $(if ($until) { $until } else { $null }) }
    return $draft
}

# --- экран таймеров агента -------------------------------------------------------------

function Show-AgentTimersScreen($Row, [scriptblock]$Refresh) {
    $agentId = Get-RowAgentId $Row
    $selected = 0
    $notice = ''
    while ($true) {
        $timers = @()
        try { $timers = @((Invoke-TimersCli @('list', '--agent', $agentId)).timers) }
        catch { $notice = Format-PanelError $_.Exception.Message }
        if ($selected -ge $timers.Count) { $selected = [Math]::Max(0, $timers.Count - 1) }

        Clear-Host
        Write-Host (Get-PanelText 'ps.timers.screen.title' @{ bot = $Row.Бот; agent = $agentId }) -ForegroundColor Cyan
        Write-Host (Get-PanelText 'ps.timers.screen.lead') -ForegroundColor DarkGray
        Write-Host ''
        if ($timers.Count -eq 0) { Write-Host ('  ' + (Get-PanelText 'ps.timers.screen.empty')) -ForegroundColor Gray }
        for ($i = 0; $i -lt $timers.Count; $i++) {
            $t = $timers[$i]
            $stateCode = Get-TimerStateCode $t
            $head = '{0} {1}' -f $(if ($i -eq $selected) { '>' } else { ' ' }), (Get-PanelText 'ps.timers.screen.row' @{ id = $t.id; title = $t.title;
                schedule = (Format-TimerScheduleText $t.schedule); next = $(if ($stateCode -eq 'on') { Format-TimerMoment ([string]$t.nextFireAt) } else { '—' }); state = (Get-TimerStateLabel $t);
                until = $(if ($t.until) { '  ' + (Get-PanelText 'ps.timers.screen.until' @{ at = (Format-TimerMoment ([string]$t.until)) }) } else { '' }) })
            if ($i -eq $selected) { Write-Host $head -ForegroundColor Black -BackgroundColor Cyan }
            else { Write-Host $head -ForegroundColor $(if ($stateCode -eq 'on') { 'White' } else { 'DarkGray' }) }
            $last = $t.lastResult
            $resultText = $(if ($last) { '{0} {1}{2}' -f (Get-TimerResultLabel ([string]$last.status)), (Format-TimerMoment ([string]$last.at)), $(if ($last.detail) { Get-PanelText 'ps.timers.detail' @{ detail = $last.detail } } else { '' }) } else { Get-PanelText 'ps.timers.screen.never' })
            Write-Host ('     ' + (Get-PanelText 'ps.timers.screen.last' @{ result = $resultText; offline = $(if ($t.whenOffline -eq 'start') { Get-PanelText 'ps.timers.offline.start' } else { Get-PanelText 'ps.timers.offline.skip' }) }) +
                $(if ([string]$t.createdBy -like 'agent:*') { Get-PanelText 'ps.timers.screen.by_agent' } else { '' }) +
                $(if ($t.origin -and (@($t.origin.foreignRecent | Where-Object { $_ }).Count -gt 0 -or $t.origin.unknown)) { Get-PanelText 'ps.timers.screen.origin' } else { '' })) -ForegroundColor $(if ($last -and $last.status -eq 'failed') { 'Red' } else { 'DarkGray' })
        }
        Write-Host ''
        Write-Host (Get-PanelText 'ps.timers.screen.keys') -ForegroundColor Yellow
        if ($notice) { Write-Host $notice -ForegroundColor $(if (Test-PanelErrorText $notice) { 'Red' } else { 'DarkGray' }) }

        $key = [Console]::ReadKey($true)
        $current = $(if ($timers.Count -gt 0) { $timers[$selected] } else { $null })
        $notice = ''
        try {
            switch ($key.Key) {
                'UpArrow' { if ($timers.Count) { $selected = ($selected - 1 + $timers.Count) % $timers.Count } }
                'DownArrow' { if ($timers.Count) { $selected = ($selected + 1) % $timers.Count } }
                'N' {
                    Write-Host ''
                    $draft = Read-TimerDraft $null
                    $draft.agent = $agentId
                    $created = (Invoke-TimersCli @('add') $draft).timer
                    $notice = Get-PanelText 'ps.timers.created' @{ id = $created.id; at = (Format-TimerMoment ([string]$created.nextFireAt)) }
                }
                'E' {
                    if ($current) {
                        Write-Host ''
                        $view = [pscustomobject]@{ title = $current.title; schedule = (Get-TimerScheduleInputText $current.schedule); prompt = $current.prompt; whenOffline = $current.whenOffline; until = $current.until }
                        $draft = Read-TimerDraft $view
                        if ($draft.Count -gt 0) { $null = Invoke-TimersCli @('edit', [string]$current.id) $draft; $notice = Get-PanelText 'ps.timers.edited' } else { $notice = Get-PanelText 'ps.timers.unchanged' }
                    }
                }
                'P' {
                    if ($current) {
                        $verb = $(if ($current.enabled) { 'pause' } else { 'resume' })
                        $null = Invoke-TimersCli @($verb, [string]$current.id)
                        $notice = $(if ($verb -eq 'pause') { Get-PanelText 'ps.timers.paused' } else { Get-PanelText 'ps.timers.resumed' })
                    }
                }
                'F' {
                    if ($current) {
                        $fired = (Invoke-TimersCli @('fire', [string]$current.id)).timer
                        $notice = Get-PanelText 'ps.timers.fired' @{ detail = $fired.lastResult.detail }
                    }
                }
                'D' {
                    if ($current) {
                        Write-Host ''
                        $answer = Read-PanelLine (Get-PanelText 'ps.timers.delete_prompt' @{ title = $current.title; yes = (Get-PanelText 'ps.timers.yes') })
                        if ($answer -and $answer -eq (Get-PanelText 'ps.timers.yes')) { $null = Invoke-TimersCli @('delete', [string]$current.id); $notice = Get-PanelText 'ps.timers.deleted' } else { $notice = Get-PanelText 'ps.timers.delete_cancelled' }
                    }
                }
                'H' {
                    $history = @((Invoke-TimersCli @('history', '--agent', $agentId)).history)
                    Clear-Host
                    Write-Host (Get-PanelText 'ps.timers.history.title' @{ agent = $agentId }) -ForegroundColor Cyan
                    if ($history.Count -eq 0) { Write-Host ('  ' + (Get-PanelText 'ps.timers.history.empty')) }
                    foreach ($item in $history) {
                        Write-Host ('  ' + (Get-PanelText 'ps.timers.history.row' @{ at = (Format-TimerMoment ([string]$item.at)); title = $item.title; result = (Get-TimerResultLabel ([string]$item.status)) }) + $(if ($item.detail) { Get-PanelText 'ps.timers.detail' @{ detail = $item.detail } } else { '' }))
                    }
                    Write-Host ''
                    Write-Host (Get-PanelText 'ps.timers.history.back') -ForegroundColor Yellow
                    $null = [Console]::ReadKey($true)
                }
                { $_ -in @('Escape', 'Q', 'T') } { return }
            }
        }
        catch { $notice = Format-PanelError $_.Exception.Message }
        if ($Refresh) { & $Refresh }
    }
}

function Get-TimerResultLabel([string]$Status) {
    switch ($Status) {
        'delivered' { return (Get-PanelText 'ps.timers.result.delivered') }
        'queued' { return (Get-PanelText 'ps.timers.result.queued') }
        'skipped' { return (Get-PanelText 'ps.timers.result.skipped') }
        'failed' { return (Get-PanelText 'ps.timers.result.failed') }
        'finished' { return (Get-PanelText 'ps.timers.result.finished') }
        default { return $Status }
    }
}

function Format-TimerScheduleText($Schedule) {
    if (-not $Schedule) { return '—' }
    if ($Schedule.kind -eq 'cron') { return (Get-PanelText 'ps.timers.every.cron' @{ expression = $Schedule.expression }) }
    $m = [int]$Schedule.everyMinutes
    if ($m % 1440 -eq 0) { return (Get-PanelText 'ps.timers.every.days' @{ count = ($m / 1440) }) }
    if ($m -eq 60) { return (Get-PanelText 'ps.timers.every.hour') }
    if ($m % 60 -eq 0) { return (Get-PanelText 'ps.timers.every.hours' @{ count = ($m / 60) }) }
    return (Get-PanelText 'ps.timers.every.minutes' @{ count = $m })
}

function Get-TimerScheduleInputText($Schedule) {
    if (-not $Schedule) { return '' }
    if ($Schedule.kind -eq 'cron') { return [string]$Schedule.expression }
    $m = [int]$Schedule.everyMinutes
    if ($m % 1440 -eq 0) { return ('{0}d' -f ($m / 1440)) }
    if ($m % 60 -eq 0) { return ('{0}h' -f ($m / 60)) }
    return ('{0}m' -f $m)
}
