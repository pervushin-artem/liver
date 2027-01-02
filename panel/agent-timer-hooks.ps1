# Таймеры панели в сессии Claude-агента: хуки доставки и команда для агента.
#
# Подключается лаунчером (agents\claude\launch.ps1). Отдельным файлом — чтобы правка
# таймеров не задевала сборку изоляции проектов в agent-isolation.ps1, которую правят
# и другие ветки.
#
# Доставка. Хук с `asyncRewake: true` Claude Code держит в фоне и, когда тот выходит
# с кодом 2, будит модель его выводом — в том числе простаивающую. Слушатель
# (console-core\timer-listener.mjs) ставится на SessionStart (подъём, /clear, сжатие)
# и на Stop (конец каждого хода — так он возвращается после каждой доставки);
# лишние экземпляры уходят сами. Проверено исполнением на claude 2.1.316.
#
# Потолок времени хука — в секундах. 1 900 000 с ≈ 22 суток: больше нельзя, Claude
# Code держит срок таймером JavaScript, а тот на значении больше 2^31 мс срабатывает
# сразу. Слушатель продлевает себя раньше (20 суток), см. timer-listener.mjs.
$script:timerHookTimeoutSeconds = 1900000

function ConvertTo-HookPath([string]$Path) { return ($Path -replace '\\', '/') }

# Флаги Node слушателя — один источник с лаунчером на Node: console-core\timer-listener.json
# (смысл и проверка вида флага — console-core\timer-listener-flags.mjs).
function Get-AgentTimerListenerFlags([string]$RepoRoot) {
    $file = Join-Path $RepoRoot 'console-core\timer-listener.json'
    $flags = @(([IO.File]::ReadAllText($file, [Text.Encoding]::UTF8) | ConvertFrom-Json).nodeFlags)
    foreach ($flag in $flags) {
        if ([string]$flag -notmatch '^--[a-zA-Z0-9][a-zA-Z0-9-]*(=[a-zA-Z0-9.-]+)?$') { throw "timer-listener.json: флаг Node не того вида: $flag" }
    }
    return $flags
}

function Get-AgentTimerHookCommand([string]$AgentId, [string]$RepoRoot, [string]$ConsoleHome) {
    $listener = Join-Path $RepoRoot 'console-core\timer-listener.mjs'
    $flags = (@(Get-AgentTimerListenerFlags $RepoRoot) | ForEach-Object { "$_ " }) -join ''
    # Прямые слэши и кавычки: команду хука Claude Code на Windows исполняет bash.
    return ('node {0}"{1}" --agent {2} --home "{3}"' -f $flags, (ConvertTo-HookPath $listener), $AgentId, (ConvertTo-HookPath $ConsoleHome))
}

function Get-AgentTimerHooks([string]$AgentId, [string]$RepoRoot, [string]$ConsoleHome) {
    $hook = [ordered]@{
        type          = 'command'
        command       = (Get-AgentTimerHookCommand $AgentId $RepoRoot $ConsoleHome)
        asyncRewake   = $true
        timeout       = $script:timerHookTimeoutSeconds
        rewakeMessage = 'Панель агентов — сработал таймер:'
        rewakeSummary = 'таймер панели'
    }
    # Второй хук Stop: ход кончился без ответа в Telegram — одно напоминание
    # (console-core\reply-check.mjs; то же у лаунчера Linux и macOS, agent-session.mjs).
    $replyCheck = [ordered]@{
        type    = 'command'
        command = ('node "{0}" --home "{1}"' -f (ConvertTo-HookPath (Join-Path $RepoRoot 'console-core\reply-check.mjs')), (ConvertTo-HookPath $ConsoleHome))
        timeout = 30
    }
    # PreToolUse на свои расписания Claude Code (CronCreate, ScheduleWakeup): если рядом писали
    # не владельцы — не отказ, а пометка модели и копии расписания панели
    # (console-core\schedule-origin.mjs; то же у Linux и macOS, agent-session.mjs).
    $scheduleOrigin = [ordered]@{
        type    = 'command'
        command = ('node "{0}" pretool --agent {1} --home "{2}"' -f (ConvertTo-HookPath (Join-Path $RepoRoot 'console-core\schedule-origin.mjs')), $AgentId, (ConvertTo-HookPath $ConsoleHome))
        timeout = 30
    }
    return [ordered]@{
        SessionStart = @([ordered]@{ hooks = @($hook) })
        Stop         = @([ordered]@{ hooks = @($hook, $replyCheck) })
        PreToolUse   = @([ordered]@{ matcher = 'CronCreate|ScheduleWakeup'; hooks = @($scheduleOrigin) })
    }
}

# Команда таймеров для агента — точной строкой, как команда расхода подписки
# (Get-AgentUsageCommand): каталог консоли агенту закрыт (запреты Read/Edit), и
# таймеры он видит и меняет только этой командой, а не открытием timers.json.
function Get-AgentTimerCommand([string]$RepoRoot, [string]$ConsoleHome) {
    $cli = ConvertTo-HookPath (Join-Path $RepoRoot 'console-core\timers.mjs')
    return ('node "{0}" --home "{1}"' -f $cli, (ConvertTo-HookPath $ConsoleHome))
}

# Разрешение исполнять ровно эту команду без вопроса — с любым хвостом аргументов
# (add/list/...). Для Bash и для PowerShell: на Windows Claude Code берёт любой.
function Get-AgentTimerAllowRules([string]$RepoRoot, [string]$ConsoleHome) {
    $command = Get-AgentTimerCommand $RepoRoot $ConsoleHome
    return @(('Bash({0} *)' -f $command), ('PowerShell({0} *)' -f $command))
}

# Инструкция агенту о таймерах — раздел «Расписания» общей памятки
# console-core\agent-guide.md (Get-AgentGuide в agent-config.ps1).

# Правила автоматического режима Claude Code: переписка с коллегами и свои таймеры
# этой командой — разрешены владельцем заранее. Текст один для всех систем —
# autoModeRules в console-core\agent-session.mjs; команда передаётся через
# переменную окружения, чтобы Windows PowerShell не съел кавычки в аргументе. Номер владельца
# (правило «личка владельца — сам владелец») ядро читает из 2FA каталога панели $ConsoleHome.
function Get-AgentAutoModeRules([string]$RepoRoot, [string]$ConsoleHome) {
    $module = ([Uri](Join-Path $RepoRoot 'console-core\agent-session.mjs')).AbsoluteUri
    $totp = ([Uri](Join-Path $RepoRoot 'console-core\guard-totp.mjs')).AbsoluteUri
    $script = "Promise.all([import('$module'), import('$totp')]).then(([m, g]) => process.stdout.write(JSON.stringify(m.autoModeRules(process.env.LIVER_TIMER_COMMAND, { ownerUserId: g.readTotpConfig({ ...process.env, AGENT_CONSOLE_HOME: process.env.LIVER_CONSOLE_HOME })?.ownerUserId }))))"
    $saved = $env:LIVER_TIMER_COMMAND
    $savedHome = $env:LIVER_CONSOLE_HOME
    $env:LIVER_TIMER_COMMAND = Get-AgentTimerCommand $RepoRoot $ConsoleHome
    $env:LIVER_CONSOLE_HOME = $ConsoleHome
    try { $answer = Invoke-LauncherNode @('-e', $script) } finally { $env:LIVER_TIMER_COMMAND = $saved; $env:LIVER_CONSOLE_HOME = $savedHome }
    if ($answer.Code -ne 0 -or @($answer.Lines).Count -eq 0) { throw 'правила автоматического режима не получены (node?)' }
    return ((@($answer.Lines) -join "`n") | ConvertFrom-Json)
}
