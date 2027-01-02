# Запуск и остановка агентов: вкладки Windows Terminal или держатель консоли внутри Liver,
# процессы с вычищенным окружением, секретарь без окна; Start-/Stop-/Restart-AgentFromRow.
# Модуль супервизора Windows: подключается точкой из panel\launch-all.ps1 и держит только
# функции — состояние ($script:… и настройки) заводит launch-all.ps1 до первого вызова.

function Add-AgentTab([string]$Title, [string]$Launcher, [string[]]$LauncherArguments = @()) {
    $script:agentTabs += [pscustomobject]@{
        Title             = $Title
        Launcher          = $Launcher
        LauncherArguments = @($LauncherArguments)
    }
}

# Агент обязан стартовать в ЧИСТОМ окружении, без переменных той сессии Claude,
# из которой запустили панель. Унаследованные CLAUDE_*/ANTHROPIC_* делают агента
# «дочерней сессией»: у него не сохраняется транскрипт и — что хуже — вообще не
# поднимается Telegram-канал, причём молча, без ошибки в логах MCP.
# Поймано исполнением: агент не поднимал канал четыре запуска подряд, а тот же
# launcher с вычищенным окружением поднял его сразу.
# Так же опасны переменные ДРУГОГО агента: с его TELEGRAM_BOT_TOKEN лаунчер взял бы чужого бота.
# Чистим здесь, в точке запуска: так это не зависит от того, кто запустил панель. Что именно —
# console-core\agent-env.json (agent-env.ps1); прокси, CODEX_HOME и пути консоли остаются.
# -Piped — ввод и вывод процесса ведёт вызывающий (решатель, supervisor-shadow.ps1), вывод — UTF-8.
function Start-ScrubbedProcess([string]$FileName, [string]$Arguments, [switch]$NoWindow, [switch]$Piped) {
    $startInfo = New-Object Diagnostics.ProcessStartInfo
    $startInfo.FileName = $FileName
    $startInfo.Arguments = $Arguments
    $startInfo.UseShellExecute = $false   # обязательно: иначе EnvironmentVariables игнорируется
    $startInfo.CreateNoWindow = [bool]$NoWindow
    if ($Piped) {
        $startInfo.RedirectStandardInput = $true
        $startInfo.RedirectStandardOutput = $true
        $startInfo.RedirectStandardError = $true
        $startInfo.StandardOutputEncoding = New-Object Text.UTF8Encoding $false
    }
    foreach ($name in @(Get-ForeignEnvNames @($startInfo.EnvironmentVariables.Keys) @('agent', 'starter', 'session'))) {
        $startInfo.EnvironmentVariables.Remove($name) | Out-Null
    }
    return [Diagnostics.Process]::Start($startInfo)
}

# Короткий вопрос ядру: строки вывода node. Ничего — не запустился, вышел с ошибкой или не уложился в срок (тогда
# снят): цикл супервизора не ждёт зависшего. Что значит «не ответило», решает вызывающий.
function Invoke-NodeLines([string[]]$Arguments, [int]$TimeoutSeconds = 10) {
    $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $node) { return }
    $process = $null
    try {
        $process = Start-ScrubbedProcess $node.Source (@($Arguments | ForEach-Object { ConvertTo-CommandLineArgument $_ }) -join ' ') -NoWindow -Piped
        $process.StandardInput.Close()
        $output = $process.StandardOutput.ReadToEndAsync()
        $null = $process.StandardError.ReadToEndAsync()   # не читать — вопрос встал бы на полном канале
        if (-not $process.WaitForExit($TimeoutSeconds * 1000)) { $process.Kill(); return }
        if ($process.ExitCode -ne 0 -or -not $output.Wait(2000)) { return }
        return @($output.Result -split '\r?\n' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    }
    catch { return }   # не запустился или вышел, пока его снимали
    finally { if ($process) { $process.Dispose() } }
}

# Аргумент для командной строки Windows (правила CommandLineToArgvW): в кавычках обратные
# косые перед кавычкой и в конце удваиваются — иначе `"C:\x y\"` съел бы закрывающую кавычку
# и склеился со следующим аргументом.
function ConvertTo-CommandLineArgument([string]$Value) {
    if ($Value -notmatch '[\s";]') { return $Value }
    $escaped = [regex]::Replace($Value, '(\\*)"', { param($m) $m.Groups[1].Value * 2 + '\"' })
    $escaped = [regex]::Replace($escaped, '(\\+)$', { param($m) $m.Groups[1].Value * 2 })
    return '"' + $escaped + '"'
}

# Аргумент wt.exe: «;» — с «\». Terminal делит по нему команды и внутри кавычек, уже после
# разбора строки: заголовок «x;программа» запустил бы программу, а агент не поднялся бы.
function ConvertTo-TerminalArgument([string]$Value) {
    return ConvertTo-CommandLineArgument $Value.Replace(';', '\;')
}

# Аргументы лаунчера вкладки. Каталог агента старой схемы Codex — без косых в конце (кроме корня
# диска): Terminal собирает строку вкладки заново и ставит кавычки, не удваивая косые, —
# последняя съела бы кавычку. То же — agentArgument в console-core\agent-launchers.mjs.
function Get-TabLauncherArguments($Tab) {
    $arguments = @($Tab.LauncherArguments | ForEach-Object { [string]$_ })
    if ($arguments.Count -eq 2 -and $arguments[0] -eq '-AgentDir' -and $arguments[1].Length -gt 3) { $arguments[1] = $arguments[1].TrimEnd([char[]]'\/') }
    return $arguments
}

# Строку вкладки Terminal пропускает через ExpandEnvironmentStrings: папка «%USERNAME%» стала бы именем
# пользователя, и экранирования у него нет. Такому агенту — своё окно (там «%» экранирует cmd).
function Test-TabNeedsWindow($Tab) {
    return [bool](@([string]$Tab.Launcher) + @(Get-TabLauncherArguments $Tab) -match '%[^%]+%')
}

# Запуск консольного процесса в ОТДЕЛЬНОМ окне.
#
# ProcessStartInfo не умеет CREATE_NEW_CONSOLE, а дочерний консольный процесс при
# UseShellExecute=$false НАСЛЕДУЕТ консоль родителя. Для панели это разрушительно:
# агент рисует свой полноэкранный интерфейс поверх пульта, а строки пульта лезут в
# диалог агента.
#
# `cmd /c start` создаёт новое окно, и очистка окружения при этом сохраняется: cmd
# получает её от ProcessStartInfo и передаёт потомку по наследству.
# Заголовок окна обязателен: без него `start` примет за заголовок первый кавычный
# токен, то есть путь к powershell, и не запустит ничего.
#
# Строку разбирает cmd.exe, а в ней данные: имя каталога агента (у Codex старой схемы —
# любое имя папки), заголовок из свободного текста реестра. Поэтому КАЖДЫЙ знак, который
# cmd толкует сам (& | < > ^ ( ) " % !), экранируется «^» — в том числе кавычки: cmd не
# знает правил CommandLineToArgvW, и «\"» внутри аргумента переключил бы его режим кавычек,
# открыв «&» снаружи. Знак % после «^» не раскрывается (имени «PATH^» нет), «!» молчит при
# /v:off; /d — без команд AutoRun из реестра. Переводы строк — пробел: cmd оборвал бы на
# них строку.
function ConvertTo-CmdEscapedLine([string]$Line) {
    $flat = [regex]::Replace([string]$Line, '[\r\n]+', ' ')
    return [regex]::Replace($flat, '[()%!^"<>&|]', '^$0')
}

# Аргументы cmd.exe для запуска в своём окне. -SameConsole (/b) — только для проверки:
# тот же разбор строки, но без нового окна.
function Get-ConsoleStartArguments([string]$FileName, [string]$Arguments, [string]$Title, [switch]$SameConsole) {
    $safeTitle = ([string]$Title) -replace '"', "'"
    $inner = ('start "{0}"{1} {2} {3}' -f $safeTitle, $(if ($SameConsole) { ' /b' } else { '' }), (ConvertTo-CommandLineArgument $FileName), $Arguments)
    return ('/d /v:off /c ' + (ConvertTo-CmdEscapedLine $inner))
}

function Start-ScrubbedConsoleProcess([string]$FileName, [string]$Arguments, [string]$Title) {
    # cmd.exe — из System32 полным путём, а не по ComSpec: переменную окружения задаёт кто угодно.
    return Start-ScrubbedProcess (Join-Path ([Environment]::SystemDirectory) 'cmd.exe') (Get-ConsoleStartArguments $FileName $Arguments $Title)
}

function Start-AgentWindow($Tab) {
    $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', [string]$Tab.Launcher) + @(Get-TabLauncherArguments $Tab)
    $commandLine = (@($arguments | ForEach-Object { ConvertTo-CommandLineArgument ([string]$_) }) -join ' ')
    Start-ScrubbedConsoleProcess 'powershell.exe' $commandLine ([string]$Tab.Title) | Out-Null
}

# Секретарь — служба без интерфейса, поэтому идёт без окна. Окно, которое
# человек закрыл, сторож секретарей (secretary-watch.ps1) поднимал бы снова и снова,
# даже при закрытой панели. Ход переписки пишет лаунчер в bridge.log каталога.
function Start-SecretaryHidden([string]$Dir) {
    $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', $secretaryLauncher, '-AgentDir', $Dir, '-Background')
    return Start-ScrubbedProcess 'powershell.exe' ((@($arguments | ForEach-Object { ConvertTo-CommandLineArgument ([string]$_) })) -join ' ') -NoWindow
}

function Get-ConsolesMode {
    $path = Join-Path (Get-AgentConsoleHome) 'settings.json'
    try {
        if (Test-Path -LiteralPath $path) {
            $mode = [string]((Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json).consoles)
            if ($mode -eq 'liver') { return 'liver' }
        }
    } catch { }
    return 'terminal'
}

# Вид агента для держателя — по лаунчеру вкладки; команду держатель строит сам.
function Get-ConsoleHolderTarget($Tab) {
    $arguments = @(Get-TabLauncherArguments $Tab)
    if ($arguments.Count -ne 2) { return $null }
    $kind = switch ([string]$Tab.Launcher) {
        $claudeLauncher { 'claude' }
        $codexLauncher { 'codex' }
        $codexLegacyLauncher { 'codex-legacy' }
        default { $null }
    }
    if (-not $kind) { return $null }
    $expected = if ($kind -eq 'codex-legacy') { '-AgentDir' } else { '-AgentId' }
    if ([string]$arguments[0] -ne $expected) { return $null }
    return [pscustomobject]@{ Kind = $kind; Agent = [string]$arguments[1] }
}

# Каталог держателя — как holderDir в console-core\agent-launchers.mjs.
function Get-ConsoleHolderDir([string]$Kind, [string]$Agent) {
    $name = $Agent
    if ($Kind -eq 'codex-legacy') {
        $sha = [Security.Cryptography.SHA256]::Create()
        try {
            # Как path.resolve в Node: без косой черты в конце (кроме корня диска).
            $full = [IO.Path]::GetFullPath($Agent)
            if ($full.Length -gt 3) { $full = $full.TrimEnd('\') }
            $bytes = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($full.ToLowerInvariant()))
        } finally { $sha.Dispose() }
        $name = (-join ($bytes | ForEach-Object { $_.ToString('x2') })).Substring(0, 16)
    }
    return Join-Path (Get-AgentConsoleHome) ('runtime\consoles\{0}-{1}' -f $Kind, $name)
}

function Test-ConsoleHolderCommandLine([string]$CommandLine) {
    # Программа — любая: без Node на машине держатель идёт на Electron (longLivedNode в
    # console-core\platform\programs.mjs). Скрипт — первым словом за ней, а не где-то в тексте роли.
    return $CommandLine -match ('^\s*("[^"]*"|\S+|[a-z]:[^":]*?\.exe)\s+"?{0}"?(\s|$)' -f [regex]::Escape($consoleHostStart))
}

# Запуск в держателе. 'started' — держатель работает (или уже работал); 'failed' — точно НЕ
# запущен (нет node или библиотек, неверные аргументы): причину скажет вызывающий, вкладка сама
# не открывается; 'unknown' — ответа не дождались, агент мог и запуститься.
function Start-ConsoleHolder($Tab, [int]$TimeoutSeconds = 20) {
    $target = Get-ConsoleHolderTarget $Tab
    $node = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $target -or -not $node -or -not (Test-Path -LiteralPath $consoleHostStart)) { return 'failed' }
    $statusFile = Join-Path (Get-ConsoleHolderDir $target.Kind $target.Agent) 'holder.json'
    $arguments = @($consoleHostStart, '--kind', $target.Kind, '--agent', $target.Agent, '--title', [string]$Tab.Title)
    $commandLine = (@($arguments | ForEach-Object { ConvertTo-CommandLineArgument ([string]$_) }) -join ' ')
    try { $process = Start-ScrubbedProcess $node.Source $commandLine -NoWindow }
    catch { return 'failed' }
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        # Запущен — когда файл состояния написал ИМЕННО этот процесс: файл от прежнего,
        # убитого держателя лежит и раньше и ничего не значит.
        if (Test-Path -LiteralPath $statusFile) {
            $holderPid = $null
            try { $holderPid = (Get-Content -LiteralPath $statusFile -Raw -Encoding UTF8 | ConvertFrom-Json).pid } catch { }
            if ($holderPid -eq $process.Id) { return 'started' }
        }
        if ($process.HasExited) {
            # 0 — агент запускался и вышел сам (отказ лаунчера): вкладка его не спасёт. 4 —
            # держатель уже работает. Прочее — агент не запущен: аргументы, библиотеки, псевдоконсоль
            # или держатель упал сам (HOLDER_EXIT в console-core\agent-launchers.mjs).
            if ($process.ExitCode -in @(0, 4)) { return 'started' }
            return 'failed'
        }
        Start-Sleep -Milliseconds 200
    }
    return 'unknown'
}

function Start-AgentTabs([object[]]$Tabs) {
    if ($Tabs.Count -eq 0) { return }

    # Пока в глобальном кэше CLI висит вердикт «нужна авторизация», плагин-канал
    # не стартует ни у одного агента — даже с валидным токеном (см.
    # channel-plugin.ps1). Снимаем вето ПЕРЕД запуском: после старта сессии
    # поздно, повторную попытку CLI не делает.
    $veto = Clear-ChannelPluginAuthVeto -CachePath $mcpAuthCachePath
    switch ($veto.Status) {
        'cleared' { Write-Host (Get-PanelText 'ps.channel.veto_cleared' @{ servers = ($veto.Removed -join ', ') }) -ForegroundColor DarkGray }
        'reset'   { Write-Host (Get-PanelText 'ps.channel.cache_reset') -ForegroundColor DarkGray }
        'failed'  { Write-Host (Get-PanelText 'ps.channel.veto_failed' @{ error = $veto.Error }) -ForegroundColor Yellow }
    }

    # В режиме «В окне Liver» окно на экране владельца само не открывается никогда: держатель
    # не поднялся — агент не запущен, причина — в строке пульта. Вкладку Windows Terminal
    # владелец выбирает сам в «Настройках» (tests/Test-ConsoleHolder.ps1).
    if ((Get-ConsolesMode) -eq 'liver') {
        foreach ($tab in $Tabs) {
            $result = Start-ConsoleHolder $tab
            if ($result -eq 'failed') {
                Write-Host (Get-PanelText 'ps.console.holder_failed' @{ title = [string]$tab.Title }) -ForegroundColor Yellow
            }
        }
        return
    }

    $terminal = Get-Command wt.exe -ErrorAction SilentlyContinue
    if ($terminal) {
        foreach ($tab in @($Tabs | Where-Object { Test-TabNeedsWindow $_ })) { Start-AgentWindow $tab }
        $Tabs = @($Tabs | Where-Object { -not (Test-TabNeedsWindow $_) })
        if ($Tabs.Count -eq 0) { return }

        # Постоянное имя окна гарантирует, что запуск из панели управления
        # добавляет вкладку к остальным агентам, а не в последнее активное окно.
        # Если такого окна ещё нет, Windows Terminal создаст его автоматически.
        $terminalArgs = @()
        $firstTab = $true

        foreach ($tab in $Tabs) {
            # Разделитель вкладок — настоящий «;», в значениях он экранирован.
            if (-not $firstTab) { $terminalArgs += (ConvertTo-CommandLineArgument ';') }
            $firstTab = $false
            $terminalArgs += @(@(
                'new-tab',
                '--title', [string]$tab.Title,
                '--suppressApplicationTitle',
                'powershell.exe',
                '-NoProfile',
                '-ExecutionPolicy', 'Bypass',
                '-File', [string]$tab.Launcher
            ) + @(Get-TabLauncherArguments $tab) | ForEach-Object { ConvertTo-TerminalArgument ([string]$_) })
        }

        $commandLine = (@('-w', $agentWindowName) + $terminalArgs) -join ' '
        try {
            $process = Start-ScrubbedProcess $terminal.Source $commandLine
            # Булев результат WaitForExit читается ОБЯЗАТЕЛЬНО: обращение к ExitCode
            # живого процесса бросает, а бросок здесь уводил в запасной путь и
            # поднимал агента ВТОРЫМ экземпляром — те самые «ДУБЛЬ xN», дерущиеся
            # за один токен.
            $exited = $process.WaitForExit(15000)
            if (-not $exited) {
                # wt ещё жив — значит окно создано и передача принята. Запасной путь
                # тут запрещён: он добавил бы второй экземпляр того же агента.
                Write-Host (Get-PanelText 'ps.wt.timeout') -ForegroundColor DarkGray
                return
            }
            if ($process.ExitCode -eq 0) { return }
            Write-Host (Get-PanelText 'ps.wt.exit_code' @{ code = $process.ExitCode }) -ForegroundColor Yellow
        }
        catch {
            Write-Host (Get-PanelText 'ps.wt.failed' @{ error = $_.Exception.Message }) -ForegroundColor Yellow
        }
        Write-Host (Get-PanelText 'ps.wt.fallback') -ForegroundColor Yellow
    }

    foreach ($tab in $Tabs) { Start-AgentWindow $tab }
}

# Дождаться замка экземпляра: пусто — свободен, иначе причина отказа словами. Держит его лаунчер вышедшего агента, пока убирает
# оставленные процессы, — не дольше предела уборки (Get-AgentLockWaitSeconds); столько и ждёт человек,
# с пульсом. -Unattended — спросить один раз: автомат повторит сам и цикл супервизора не держит. Уборка
# зависла — её лаунчер снимается. Лаунчер ещё поднимает агента — ждать нечего, ответ сразу.
function Wait-AgentLockFree($Row, [switch]$Unattended) {
    $dir = [string]$Row.Dir
    if (-not $dir) { return '' }
    $lock = Get-AgentLockState $dir
    if ($lock.Rising) { return (Get-PanelText 'ps.start.rising' @{ bot = $Row.Бот }) }
    $locked = Get-PanelText 'ps.start.locked' @{ bot = $Row.Бот }
    if ($lock.Held -and -not $lock.Stuck -and -not $lock.Manual -and -not $Unattended) {
        $deadline = (Get-Date).AddSeconds((Get-AgentLockWaitSeconds))
        while ((Test-AgentInstanceLockHeld $dir) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 200; Send-SupervisorPulse }
        $script:processSnapshot = $null
        $lock = Get-AgentLockState $dir
    }
    if (-not $lock.Stuck) { return $(if ($lock.Held) { $locked } else { '' }) }
    foreach ($name in @('LockStuck', 'LockHeld')) { $Row | Add-Member -NotePropertyName $name -NotePropertyValue $true -Force }
    $Row | Add-Member -NotePropertyName LockHolderId -NotePropertyValue $lock.HolderId -Force
    $null = Stop-StuckLaunchers @($Row) { Send-SupervisorPulse }
    return $(if (Test-AgentInstanceLockHeld $dir) { $locked } else { '' })
}

# Запуск уже отдан и ещё идёт: процесса не видно, но второй лаунчер был бы лишним. Отметку снимает проход
# строк, увидевший процесс.
function Test-AgentRising([string]$Dir, [datetime]$Now = (Get-Date)) {
    $launched = $script:launchRequestedAt[$Dir]
    return [bool]($launched -and ($Now - $launched).TotalSeconds -lt $launchGraceSeconds)
}

# -Unattended — запускает не человек, а сон, принятая работа, расписание, таймер, сторож или подъём после паузы.
function Start-AgentFromRow($Row, [switch]$Unattended) {
    if ($Row.Problem) { throw ([string]$Row.Problem) }
    if ($Row.Disabled) { throw (Get-PanelText 'ps.start.disabled' @{ bot = $Row.Бот }) }
    # Лаунчер такого не поднимет (console-core\guard.mjs) — не открываем вкладку,
    # которая только покажет отказ. Касается и сна, и расписания, и веб-команд.
    if ($Row.StateCode -eq 'access-blocked') { throw (Get-PanelText 'ps.start.access_blocked' @{ bot = $Row.Бот }) }
    # Агент Codex, которого лаунчер не поднимет без изоляции. Провал самопроверки
    # моста запуск НЕ запрещает: повторить старт после починки — и есть разбор.
    if ($Row.IsolationProblem) { throw (Get-PanelText 'ps.start.isolation' @{ bot = $Row.Бот; reason = $Row.IsolationProblem }) }
    if (-not (Test-Path -LiteralPath $Row.Launcher)) {
        throw (Get-PanelText 'ps.start.no_launcher' @{ path = $Row.Launcher })
    }
    # Поводы у автоматов разные (сообщение, таймер, расписание, работа на диске), а строка у них — прошлого
    # прохода: второй повод, пришедший, пока лаунчер ещё не взял замок, открыл бы второй.
    if ($Unattended -and (Test-AgentRising ([string]$Row.Dir))) { throw (New-AgentLockedError (Get-PanelText 'ps.start.rising' @{ bot = $Row.Бот })) }
    # Новое решение запустить отменяет прежнее «остановить, если встанет» (agent-pause.ps1).
    if ($script:pauseLateStops) { $script:pauseLateStops.Remove([string]$Row.Key) }
    # Замок держит лаунчер живого экземпляра — кто бы его ни поднял. Лаунчер и
    # сам откажется от второго, но вкладка-пустышка оператору ни к чему.
    $refusal = Wait-AgentLockFree $Row -Unattended:$Unattended
    if ($refusal) { throw (New-AgentLockedError $refusal) }
    Clear-AgentOperatorStop ([string]$Row.Dir)   # любой подъём отменяет «остановлен человеком» (operator-stop.ps1)
    $script:launchRequestedAt[[string]$Row.Dir] = Get-Date
    if ($Row.Kind -eq 'secretary') { Start-SecretaryHidden ([string]$Row.Dir); return }
    Start-AgentTabs -Tabs @([pscustomobject]@{
        Title             = [string]$Row.Title
        Launcher          = [string]$Row.Launcher
        LauncherArguments = @($Row.Arguments)
    })
}

# -Drain — для тех, кто решил «агент простаивает» СНАРУЖИ (сон): между проверкой
# простоя и остановкой мост мог принять новое сообщение, и прервать этот ход
# значило бы молча потерять просьбу оператора. Мост Codex и роутер чатов Claude
# («сессия на чат») в этом режиме доделывают принятые ходы и уходят сами; добивать
# их по таймауту нельзя. Так же служба Linux и macOS (console-core/service). Остановка
# оператором (клавиша) — без -Drain: ход прерывается, история сохраняется, вкладка закрывается.
# -NoWait — только попросить, для остановки многих сразу (Stop-AgentRowsBounded): 'pending' — агенту
# Codex отдан stop.request, ждёт и снимает вызывающий; 'tree' — снять процессы (Get-RowStopTargets)
# должен вызывающий, всех одним вызовом; пусто — снимать некого. -Kill — без вежливой просьбы:
# снятие сразу (Codex, не вышедший за отведённое время).
function Stop-AgentFromRow($Row, [switch]$Drain, [switch]$NoWait, [switch]$Kill) {
    # Агент запущен мимо панели: его процесса не видно, а замок занят. Известен лаунчер — снимается он со
    # всем, что под ним; нет — остановить некого, и сказать «остановлен» было бы неправдой.
    if (-not $Row.ProcessId -and $Row.LockHeld -and -not $Row.LockHolderId) { throw (Get-PanelText 'ps.quit.locked') }
    # У каталога может оказаться несколько сессий (см. Get-ClaudeAgentInfo).
    # «Остановить» обязано убрать их все, иначе невидимый дубль продолжит
    # держать токен и писать в тот же транскрипт.
    $targets = @(Get-RowStopTargets $Row)
    if ($targets.Count -eq 0) { return }
    $main = [int]$(if ($Row.ProcessId) { $Row.ProcessId } else { $targets[0].Root })
    $extra = @($targets | Where-Object { $_.Root -ne $main })
    $pulse = { Send-SupervisorPulse }

    if (-not (Get-Process -Id $main -ErrorAction SilentlyContinue)) { $targets = $extra }
    # Роутер чатов по router\stop.request перестаёт брать новые сообщения, доводит начатые
    # ходы сессий чатов и выходит сам (claude-router/router.mjs); вкладка закрывается за ним.
    elseif ($Drain -and $Row.ChatRouter) {
        Write-Utf8NoBomAtomic (Join-Path ([string]$Row.Dir) 'router\stop.request') ('drain {0}' -f [DateTimeOffset]::Now.ToString('O'))
        $targets = $extra
    }
    # Codex app-server пишет историю инструментов потоково. Принудительное
    # завершение node.exe посередине tool-call оставляет вызов без результата и
    # после resume даёт "Custom tool call output is missing". Просим мост
    # прервать активный turn, сохранить историю и закрыть вкладку штатно.
    # Моста нет, а снимается лаунчер — просить некого: просьба дождалась бы следующего моста.
    elseif ($Row.ProcessId -and (Get-RowEngine $Row).harness -eq 'codex') {
        $stopRequest = Join-Path ([string]$Row.Dir) 'state\stop.request'
        if (-not $Kill) {
            # Атомарно (временный файл + переименование): мост читает режим по событию
            # появления файла и не должен увидеть его пустым.
            $mode = $(if ($Drain) { 'drain' } else { 'interrupt' })
            Write-Utf8NoBomAtomic $stopRequest ('{0} {1}' -f $mode, [DateTimeOffset]::Now.ToString('O'))
            if ($NoWait) { return 'pending' }
            if ($Drain) { $targets = $extra }
            else {
                $deadline = (Get-Date).AddSeconds(25)
                do {
                    Start-Sleep -Milliseconds 100
                    & $pulse
                    $stillRunning = Get-Process -Id $main -ErrorAction SilentlyContinue
                } while ($stillRunning -and (Get-Date) -lt $deadline)
                if (-not $stillRunning) { $targets = $extra }
            }
        }
        if (-not $Drain -and $targets.Count -gt $extra.Count) { Remove-Item -LiteralPath $stopRequest -Force -ErrorAction SilentlyContinue }
    }
    if ($targets.Count -eq 0) { return }
    if ($NoWait) { return 'tree' }

    # Завершаем только процессы выбранного агента. Launcher теперь работает без
    # -NoExit: после завершения агента он штатно заканчивает работу, и Windows
    # Terminal автоматически закрывает соответствующую вкладку. Снятие, которое не
    # подтверждено, — отказ, но уже после того, как сняты остальные сессии.
    $failures = Stop-AgentTrees $targets $pulse
    foreach ($failure in $failures.Values) { throw $failure }
}

function Restart-AgentFromRow($Row) {
    if (Test-RowAlive $Row) {
        $targets = @(Get-RowStopTargets $Row)
        Stop-AgentFromRow $Row
        foreach ($target in $targets) { if (-not (Wait-AgentProcessExit $target.Root)) { throw (Get-PanelText 'ps.restart.timeout' @{ pid = $target.Root }) } }
    }
    $script:processSnapshot = $null
    $fresh = Find-RowByKey @(Get-AgentStatusRows) ([string]$Row.Key)
    Start-AgentFromRow $(if ($fresh) { $fresh } else { $Row })
}

function Wait-AgentProcessExit([int]$ProcessId, [int]$TimeoutMilliseconds = 5000) {
    $deadline = (Get-Date).AddMilliseconds($TimeoutMilliseconds)
    while ((Get-Date) -lt $deadline) {
        if (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) { return $true }
        Start-Sleep -Milliseconds 100
    }
    return $false
}
