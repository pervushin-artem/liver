# Равенство двух служб агентов, сторона Windows: супервизор (panel\launch-all.ps1 и его модули)
# считает строки по золотым наборам tests\fixtures\supervisor-parity\<случай>\ — тем же, что
# сверяет tests\test-supervisor-parity.mjs службой Linux и macOS (там же — устройство набора).
# Функции — настоящие, из кода супервизора разбором AST (tests\helpers\SupervisorSource.ps1);
# подменён только снимок процессов (Get-ProcessSnapshot): процессы набора строятся так, как их
# видит Win32_Process, — окно лаунчера и под ним мост или роутер. Факты, которые Windows хранит
# по-своему (токен, неодобренный доступ, включён ли сон), набор кладёт в их форме Windows.
# Сверяется код состояния и номер процесса; подпись — из каталога состояний, не литералом.
. (Join-Path $PSScriptRoot 'helpers\StrictCommands.ps1')
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
. (Join-Path $PSScriptRoot 'helpers\ShadowAnswer.ps1')
$repoRoot = Split-Path $PSScriptRoot -Parent
$fixtures = Join-Path $PSScriptRoot 'fixtures\supervisor-parity'
$side = 'windows'

$failed = 0
$passed = 0
function Assert-Equal([string]$Name, $Actual, $Expected) {
    if ("$Actual" -ceq "$Expected") { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}: ждали '{1}', получили '{2}'" -f $Name, $Expected, $Actual) -ForegroundColor Red }
}

$ast = Get-SupervisorAst $repoRoot   # для проверки по дереву в конце

# Снимок процессов набора вместо Win32_Process.
$script:fakeProcesses = @{}
# Держится, пока идёт проход, — как у супервизора: ответ решателя узнают по самому снимку.
function Get-ProcessSnapshot {
    if (-not $script:processSnapshot -or (Get-Date) -ge $script:processSnapshotHoldUntil) { $script:processSnapshot = [pscustomobject]@{ CapturedAt = (Get-Date); ById = $script:fakeProcesses } }
    return $script:processSnapshot
}
# Замок экземпляра — факт набора (locked), а не мьютекс этой машины.
$script:lockedDirs = @{}
function Test-AgentInstanceLockHeld([string]$StateDir) { return [bool]$script:lockedDirs[$StateDir] }
# Подъём агента — запись в список: вкладок набор не открывает.
function Start-AgentFromRow($Row, [switch]$Unattended) { $script:raised += [string]$Row.Key; $script:launchRequestedAt[[string]$Row.Dir] = Get-Date }
# Запущен startedMinutesAgo минут назад (case.json; без него — 5, как в наборе Node).
function Add-FakeProcess([int]$Id, [int]$Parent, [string]$Name, [string]$CommandLine, [double]$StartedMinutesAgo = 5) {
    $script:fakeProcesses[$Id] = [pscustomobject]@{
        ProcessId = $Id; ParentProcessId = $Parent; Name = $Name; CommandLine = $CommandLine
        CreationDate = (Get-Date).AddMinutes(-$StartedMinutesAgo); WorkingSetSize = [long]0; PrivatePageCount = [long]0
    }
}

# Состояние, которое launch-all.ps1 заводит до первого прохода.
$claudeLauncher = Join-Path $repoRoot 'agents\claude\launch.ps1'
$codexLauncher = Join-Path $repoRoot 'agents\codex\launch.ps1'
$codexLegacyLauncher = Join-Path $repoRoot 'agents\codex\launch-telegram-agent.ps1'
$secretaryLauncher = Join-Path $repoRoot 'agents\secretary\launch.ps1'
$consoleHostStart = Join-Path $repoRoot 'console-host\start.mjs'
$launchGraceSeconds = 120
$wakeMaxAttempts = 3
$Once = $false
$script:codeChangedAt = $null
$script:sleepConfig = Get-SupervisorSleepConfig
$script:shadow = $null

# Всё, что в строке зависит от состояния агента; время последнего сообщения сверяется отдельно, с допуском.
function Format-RowFacts($Row) {
    return ('{0} «{1}» {2} [{3}] канал {4} вне вкладки {5} роутер {6} помощники {7} обрыв {8} {9} лимит {10} {11} чатов {12}' -f $Row.StateCode, $Row.Статус, $Row.ProcessId, (@($Row.ProcessIds) -join ','), [bool]$Row.ChannelUp,
        [bool]$Row.ВнеВкладки, [bool]$Row.ChatRouter, [bool]$Row.Helpers, $Row.ApiStall, $Row.StallKind, [bool]$Row.LimitActive, $Row.LimitUntil, @($Row.Chats | Where-Object { $_ }).Count)
}

function Read-FixtureJson([string]$Path) { return ([IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8) | ConvertFrom-Json) }

# Шаблоны файлов набора: {{now}}, {{now-45s}} (s, m, h) — время UTC; {{root}} — корень мира (для JSON).
function Expand-FixtureText([string]$Text, [datetime]$NowUtc, [string]$Root) {
    $out = New-Object Text.StringBuilder
    $last = 0
    foreach ($match in [regex]::Matches($Text, '\{\{now(?:-(\d+)([smh]))?\}\}')) {
        [void]$out.Append($Text.Substring($last, $match.Index - $last))
        $at = $NowUtc
        if ($match.Groups[1].Success) {
            $count = [int]$match.Groups[1].Value
            if ($match.Groups[2].Value -ceq 's') { $at = $at.AddSeconds(-$count) }
            elseif ($match.Groups[2].Value -ceq 'm') { $at = $at.AddMinutes(-$count) }
            else { $at = $at.AddHours(-$count) }
        }
        [void]$out.Append($at.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', [Globalization.CultureInfo]::InvariantCulture))
        $last = $match.Index + $match.Length
    }
    [void]$out.Append($Text.Substring($last))
    return $out.ToString().Replace('{{root}}', $Root.Replace('\', '\\'))
}

# Файлы набора в мир. $Late — части мира, которые появляются, когда супервизор уже работает:
# без -Only они пропускаются, с -Only копируются только они.
function Copy-FixtureTree([string]$From, [string]$To, [datetime]$NowUtc, [string[]]$Late, [switch]$Only) {
    $base = [IO.Path]::GetFullPath($From).TrimEnd('\')
    foreach ($file in @(Get-ChildItem -LiteralPath $base -Recurse -File)) {
        $rel = [IO.Path]::GetFullPath($file.FullName).Substring($base.Length).TrimStart('\')
        $slashed = $rel.Replace('\', '/')
        $isLate = @($Late | Where-Object { $_ -and ($slashed -eq $_ -or $slashed.StartsWith($_ + '/')) }).Count -gt 0
        if ($isLate -ne [bool]$Only) { continue }
        $target = Join-Path $To $rel
        New-Item -ItemType Directory -Force -Path (Split-Path $target -Parent) | Out-Null
        $text = [IO.File]::ReadAllText($file.FullName, [Text.Encoding]::UTF8)
        [IO.File]::WriteAllText($target, (Expand-FixtureText $text $NowUtc $To), (New-Object Text.UTF8Encoding $false))
    }
}

# Что должна дать эта сторона: норма или пометка нынешнего расхождения (drift.windows).
function Get-ExpectedValue($Item, [string]$Field) {
    if ($Item.drift -and $Item.drift.PSObject.Properties[$side]) { return [string]$Item.drift.$side }
    return [string]$Item.$Field
}

$saved = @{}
foreach ($name in @('AGENT_CONSOLE_HOME', 'AGENT_CONSOLE_CLAUDE_CHANNELS', 'AGENT_CONSOLE_CODEX_CHANNELS', 'AGENT_CONSOLE_SECRETARY_HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'AGENT_CONSOLE_CLAUDE_JSON')) { $saved[$name] = [Environment]::GetEnvironmentVariable($name) }
$utf8 = New-Object Text.UTF8Encoding $false

Write-Host 'Числа супервизора — из console-core\supervisor-policy.json:' -ForegroundColor Cyan
$policy = Read-FixtureJson (Join-Path $repoRoot 'console-core\supervisor-policy.json')
$sleepConfig = Get-SupervisorSleepConfig
Assert-Equal 'настройка сна — из таблицы' ('{0}|{1}|{2}|{3}|{4}|{5}' -f $sleepConfig.IdleMinutes, $sleepConfig.OutdatedIdleMinutes, $sleepConfig.ProbeSeconds, $sleepConfig.MaxProbes, $sleepConfig.FloodBackoffSeconds, $sleepConfig.FailGraceSeconds) ('{0}|{1}|{2}|{3}|{4}|{5}' -f $policy.sleep.idleMinutes, $policy.sleep.outdatedIdleMinutes, $policy.sleep.probeSeconds, $policy.sleep.maxProbes, $policy.sleep.floodBackoffSeconds, $policy.sleep.failGraceSeconds)
$literal = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -match '^\$(sleepIdleMinutes|scheduleSweepSeconds|scheduleGiveUpMinutes|scheduleRelaunchSeconds|codexWakeLeadMinutes|consoleReadySeconds)$' -and $n.Right.Extent.Text -match '^\d+$' }, $true))
Assert-Equal 'числа расписания и сна в launch-all.ps1 — не литералами' $literal.Count 0

$cases = @(Get-ChildItem -LiteralPath $fixtures -Directory | Sort-Object Name)
Assert-Equal 'золотые наборы прочитаны' ($cases.Count -ge 15) $true
foreach ($case in $cases) {
    Write-Host ('Набор {0}:' -f $case.Name) -ForegroundColor Cyan
    $root = New-TestTempDir 'ac-parity'
    try {
        $spec = Read-FixtureJson (Join-Path $case.FullName 'case.json')
        $expected = Read-FixtureJson (Join-Path $case.FullName 'expected.json')
        $env:AGENT_CONSOLE_HOME = Join-Path $root 'home'
        $env:AGENT_CONSOLE_CLAUDE_CHANNELS = Join-Path $root 'claude'
        $env:AGENT_CONSOLE_CODEX_CHANNELS = Join-Path $root 'codex'
        $env:AGENT_CONSOLE_SECRETARY_HOME = Join-Path $root 'secretary'
        # Транскрипты и настройки Claude Code — в профиле: у набора он свой.
        $env:USERPROFILE = $root
        $env:CLAUDE_CONFIG_DIR = $null
        $env:AGENT_CONSOLE_CLAUDE_JSON = $null
        foreach ($dir in @($env:AGENT_CONSOLE_HOME, $env:AGENT_CONSOLE_CLAUDE_CHANNELS, $env:AGENT_CONSOLE_CODEX_CHANNELS, $env:AGENT_CONSOLE_SECRETARY_HOME)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
        $nowUtc = (Get-Date).ToUniversalTime()
        $late = @($spec.late | Where-Object { $_ })
        Copy-FixtureTree (Join-Path $case.FullName 'files') $root $nowUtc $late

        $facts = @{}
        if ($spec.agents) { foreach ($prop in @($spec.agents.PSObject.Properties)) { $facts[$prop.Name] = $prop.Value } }
        $script:lockedDirs = @{}
        $script:lockHeldSince = @{}
        $script:agentSeenAt = @{}
        foreach ($key in @($facts.Keys | Where-Object { $facts[$_].locked -eq $true })) {
            $kind, $name = $key -split ':', 2
            $lockedDir = $(if ($kind -eq 'codex') { Get-CodexAgentStateDir $name } else { Get-ClaudeAgentStateDir $name })
            $script:lockedDirs[$lockedDir] = $true
            $script:lockHeldSince[$lockedDir] = (Get-Date).AddMinutes(-1)
        }
        # Токен бота — в форме Windows: .env (его читает проба сна) и token.dpapi у Codex; у секретаря — в
        # secretary.json, как на всех системах.
        foreach ($key in @($facts.Keys)) {
            $kind, $name = $key -split ':', 2
            if ($facts[$key].token -ne $true) { continue }
            if ($kind -eq 'secretary') {
                $secretaryFile = Join-Path (Join-Path $env:AGENT_CONSOLE_SECRETARY_HOME $name) 'secretary.json'
                $settings = $(if (Test-Path -LiteralPath $secretaryFile) { Read-FixtureJson $secretaryFile } else { $null })
                if ($settings) { $settings | Add-Member -Force -NotePropertyName token -NotePropertyValue '123456:parity'; [IO.File]::WriteAllText($secretaryFile, ($settings | ConvertTo-Json -Depth 6), $utf8) }
                continue
            }
            $agentDir = $(if ($kind -eq 'codex') { Get-CodexAgentStateDir $name } else { Get-ClaudeAgentStateDir $name })
            New-Item -ItemType Directory -Force -Path $agentDir | Out-Null
            [IO.File]::WriteAllText((Join-Path $agentDir '.env'), "TELEGRAM_BOT_TOKEN=123456:parity`n", $utf8)
            if ($kind -eq 'codex') { [IO.File]::WriteAllText((Join-Path $agentDir 'token.dpapi'), ('ab' * 16), $utf8) }
        }

        $claudeRoot = Get-ClaudeChannelsRoot
        $codexRoot = Get-CodexChannelsRoot
        $secretaryRoot = Get-SecretaryRoot
        $claudeProjectsRoot = Join-Path $root '.claude\projects'
        $script:sleepEnabled = ($spec.sleepEnabled -ne $false)
        $script:probeFailed = @{}
        $script:agentTokens = @{}
        $script:agentTokenMissAt = @{}
        $script:launchRequestedAt = @{}
        $script:channelLostAt = @{}
        $script:trustProbe = @{}
        $script:transcriptCache = @{}
        $script:activityCache = @{}
        $script:wakeState = @{}
        $script:secretaryWatch = @{}
        $script:supervisorProblems = @{}
        $script:registryNotice = ''
        $script:publishedNotice = ''
        $script:processSnapshotHoldUntil = [DateTime]::MinValue
        $script:sleepState = New-SleepState
        # Неодобренный доступ — карта супервизора «вид:id» (Update-AccessGuardLine).
        $script:accessBlocked = @{}
        foreach ($key in @($facts.Keys)) {
            if ($facts[$key].accessBlocked -ne $true) { continue }
            $kind, $name = $key -split ':', 2
            $script:accessBlocked[$(if ($kind -eq 'codex') { 'codex-registry:' + $name } else { $key })] = 'unapproved'
        }

        # Супервизор запущен: реестр и секретари прочитаны.
        $script:agentConfig = Read-AgentConsoleConfig
        $script:registryStamp = Get-RegistryStamp
        $script:claudeBots = @(Get-ClaudeBotsFromConfig $script:agentConfig)
        $script:codexBots = @(Get-CodexBotsFromConfig $script:agentConfig)
        $script:secretaryBots = @(Get-SecretaryBots)
        if ($late.Count) { Copy-FixtureTree (Join-Path $case.FullName 'files') $root $nowUtc $late -Only }

        # Процессы — как их видит Win32_Process: окно лаунчера во вкладке и под ним мост или роутер.
        $script:fakeProcesses = @{}
        Add-FakeProcess 900 4 'WindowsTerminal.exe' 'WindowsTerminal.exe' 100000
        foreach ($key in @($facts.Keys)) {
            $pidValue = [int]$facts[$key].pid
            if ($pidValue -le 0) { continue }
            $kind, $name = $key -split ':', 2
            $window = $pidValue + 50000
            $started = $(if ($null -ne $facts[$key].startedMinutesAgo) { [double]$facts[$key].startedMinutesAgo } else { 5 })
            $shell = '"powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "{0}" {1}'
            if ($kind -eq 'claude' -and $facts[$key].shared) {
                # Общий режим: claude.exe под лаунчером, плагин Telegram (bot.pid) — под ним.
                Add-FakeProcess $window 900 'powershell.exe' ($shell -f $claudeLauncher, ('-AgentId ' + $name)) $started
                Add-FakeProcess $pidValue $window 'claude.exe' '"claude.exe"' $started
                $agentDir = Get-ClaudeAgentStateDir $name
                if ($facts[$key].channelLost) { $script:channelLostAt[$agentDir] = (Get-Date).AddMinutes(-1) }
                else {
                    Add-FakeProcess ($pidValue + 70000) $pidValue 'bun.exe' '"bun.exe" run' $started
                    [IO.File]::WriteAllText((Join-Path $agentDir 'bot.pid'), [string]($pidValue + 70000), $utf8)
                }
            }
            elseif ($kind -eq 'claude') {
                Add-FakeProcess $window 900 'powershell.exe' ($shell -f $claudeLauncher, ('-AgentId ' + $name)) $started
                Add-FakeProcess $pidValue $window 'node.exe' ('"node.exe" "{0}"' -f (Join-Path $repoRoot 'claude-router\router.mjs')) $started
            }
            elseif ($kind -eq 'secretary') {
                $agentDir = Join-Path $secretaryRoot $name
                Add-FakeProcess $window 900 'powershell.exe' ($shell -f $secretaryLauncher, ('-AgentDir "{0}"' -f $agentDir)) $started
                Add-FakeProcess $pidValue $window 'node.exe' ('"node.exe" "{0}" "{1}"' -f (Join-Path $repoRoot 'secretary-bridge\bridge.mjs'), $agentDir) $started
            }
            else {
                Add-FakeProcess $window 900 'powershell.exe' ($shell -f $codexLauncher, ('-AgentId ' + $name)) $started
                Add-FakeProcess $pidValue $window 'node.exe' ('"node.exe" "{0}"' -f (Join-Path $repoRoot 'codex-bridge\bridge.mjs')) $started
            }
        }

        # Лежащий с принятой работой поднимается (Invoke-PendingWorkWake): дальше строка — «запускается».
        $script:raised = @()
        $script:pendingWake = @{ NextAt = [DateTime]::MinValue; Tried = @{} }
        $wake = @($expected.wake | Where-Object { $_ } | ForEach-Object { [string]$_.key })
        $null = Invoke-PendingWorkWake (Get-ActiveRows @(Get-AgentStatusRows))
        Assert-Equal 'подняты только те, кого ждёт принятая работа' ($script:raised -join ', ') ($wake -join ', ')

        $rows = @(Get-AgentStatusRows)
        foreach ($item in @($expected.rows)) {
            $want = Get-ExpectedValue $item 'state'
            $row = @($rows | Where-Object { $_.Key -eq [string]$item.key })[0]
            if ($want -eq 'missing') { Assert-Equal ('{0}: строки нет' -f $item.key) ([bool]$row) $false; continue }
            if (-not $row) { Assert-Equal ('{0}: строка есть' -f $item.key) $false $true; continue }
            Assert-Equal ('{0}: состояние' -f $item.key) $row.StateCode $want
            Assert-Equal ('{0}: номер процесса' -f $item.key) ([int]$row.ProcessId) ([int]$item.pid)
            if ($null -ne $item.channel) { Assert-Equal ('{0}: слышит ли Telegram' -f $item.key) ([bool]$row.ChannelUp) ([bool]$item.channel) }
            Assert-Equal ('{0}: подпись — из каталога состояний' -f $item.key) $row.Статус (Get-AgentStateLabel $want)
        }

        # Решатель на Node (console-core\service\windows-part.mjs) по тому же снимку и файлам: те же строки. Отсчёт
        # простоя супервизор ведёт позже, на тике (sleep — tests\Test-SupervisorShadow.ps1); неодобренный доступ
        # набор кладёт в карту супервизора, а не на диск.
        $script:shadow = New-SupervisorShadow
        Send-ShadowPass $rows
        Wait-ShadowAnswer
        Assert-Equal 'решатель на Node ответил' $script:shadow.Passes 1
        $different = @($script:shadow.Open.GetEnumerator() | Where-Object { $key = ($_.Key -split '\|')[1]; $_.Key -notlike 'sleep|*' -and -not ($facts[$key] -and $facts[$key].accessBlocked) } | ForEach-Object { '{0}: {1} / {2}' -f $_.Key, $_.Value.Mine, $_.Value.Theirs } | Sort-Object)
        Assert-Equal 'и считает те же строки' ($different -join '; ') ''
        Stop-SupervisorShadow

        # Переключатель включён: строки — по ответу решателя (supervisor-node-rows.ps1), и они те же целиком.
        $script:nodeDecides = @{ Rows = $true }
        $script:latestRows = $rows
        $script:shadow = New-SupervisorShadow
        $nodeRows = @(Get-AheadRows)
        Assert-Equal 'по ответу решателя — все, кроме запущенных вручную и негодных' (@($nodeRows | Where-Object { -not $_.FromNode } | ForEach-Object Key) -join ', ') (@($rows | Where-Object { $_.Problem -or $_.StateCode -eq 'manual' } | ForEach-Object Key) -join ', ')
        for ($i = 0; $i -lt $rows.Count; $i++) {
            $key = [string]$rows[$i].Key
            if ($facts[$key] -and $facts[$key].accessBlocked) { continue }
            Assert-Equal ('{0}: строка по ответу решателя та же' -f $key) ('{0} {1}' -f $nodeRows[$i].Key, (Format-RowFacts $nodeRows[$i])) ('{0} {1}' -f $key, (Format-RowFacts $rows[$i]))
            $gap = [Math]::Abs([double](ConvertTo-ShadowMs $nodeRows[$i].LastActivity) - [double](ConvertTo-ShadowMs $rows[$i].LastActivity))
            Assert-Equal ('{0}: и время последнего сообщения' -f $key) ($gap -le 5000) $true
        }
        Send-ShadowPass $nodeRows
        Assert-Equal 'взятое из ответа с ним же не сверяется' (@($script:shadow.Open.Keys | Where-Object { $_ -match '^(state|pid|activity|copies|channel|tab|limit)\|' -and $nodeRows[[array]::IndexOf(@($nodeRows.Key), ($_ -split '\|')[1])].FromNode }) -join ', ') ''
        Stop-SupervisorShadow
        $script:nodeDecides = $null
        $script:shadow = $null

        # Решение сна — настоящими действиями супервизора; подменены только внешние: остановка
        # (записывается), подъём, фоновая работа по живому дереву процессов и Telegram.
        $sleepItems = @($expected.sleep | Where-Object { $_ })
        if ($sleepItems.Count) {
            $script:stopped = @()
            $actions = New-SupervisorSleepActions
            $actions.StopAgent = { param($row) $script:stopped += [string]$row.Key }
            $actions.StartAgent = { param($row) throw ('набор равенства не поднимает агентов: ' + $row.Key) }
            $actions.HasBackgroundWork = { param($row) $false }
            $actions.StartProbe = { param($token) $null }
            $actions.PollProbe = { param($handle) @{ Done = $true; Ok = $true; Count = 0; Error = '' } }
            [void](Update-SleepState (New-SleepState) $rows (Get-Date) (Get-SupervisorSleepConfig) $actions)
            foreach ($item in $sleepItems) {
                $decision = $(if ($script:stopped -contains [string]$item.key) { 'sleep' } else { 'refuse' })
                $wantDecision = Get-ExpectedValue $item 'decision'
                Assert-Equal ('{0}: решение сна' -f $item.key) $decision $wantDecision
                if ($decision -ne $wantDecision) {
                    # Разбор расхождения: из чего Update-SleepState сложил решение.
                    $row = @($rows | Where-Object { $_.Key -eq [string]$item.key })[0]
                    $savedPreference = $ErrorActionPreference
                    $ErrorActionPreference = 'Continue'
                    $raw = (@(& node (Join-Path $repoRoot 'console-core\service\pending-work.mjs') ([string](Get-RowEngine $row).id) ([string]$row.Бот) ([string]$row.Dir) 2>&1) | ForEach-Object { "$_" }) -join ' '
                    $ErrorActionPreference = $savedPreference
                    Write-Host ('         pending-work.mjs {0} {1} {2}: {3}' -f (Get-RowEngine $row).id, $row.Бот, $row.Dir, $raw)
                    Write-Host ('         токен: {0}; таймеры: {1}; принятая работа: {2}; простой с: {3}; запущен: {4}; роутер: {5}' -f [bool](& $actions.GetToken ([string]$row.Dir)), ((& $actions.GetTimers $row) | ConvertTo-Json -Compress), (Test-AgentPendingWork $row), $row.LastActivity, $row.ProcessStartedAt, $row.ChatRouter)
                }
            }
        }
    }
    catch {
        $script:failed++
        Write-Host ('  ПРОВАЛ набор {0}: {1} ({2})' -f $case.Name, $_.Exception.Message, $_.InvocationInfo.PositionMessage) -ForegroundColor Red
    }
    finally {
        if (-not (Remove-TestTempDir $root)) { $script:failed++ }
    }
}

Write-Host 'Новая сессия и агент без транскрипта:' -ForegroundColor Cyan
$root = New-TestTempDir 'ac-new-session'
try {
    $projects = Join-Path $root 'projects'
    $folder = Join-Path $projects 'p'
    $agentDir = Join-Path $root 'a'
    foreach ($dir in @($agentDir, $folder)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $sessionFile = Join-Path $agentDir 'session.id'
    $record = '{"type":"assistant","timestamp":"2026-12-01T10:00:00.000Z","message":{"content":[{"type":"text","text":"x"}]}}' + "`n"
    # Папка записана давно: отметке верят. projectsStamp живёт секунду — каждая проверка начинает новый проход.
    $newPass = { param($FolderTime) if ($FolderTime) { [IO.Directory]::SetLastWriteTime($folder, $FolderTime) }; $script:projectsStamp = $null; [bool](Get-ClaudeLastActivity $agentDir $projects) }
    $old = (Get-Date).AddHours(-1)
    $missAgo = { param($Seconds) $script:transcriptCache[$agentDir].At = [DateTime]::UtcNow.AddSeconds(-$Seconds) }
    $script:transcriptCache = @{}
    [IO.File]::WriteAllText($sessionFile, '00000000-0000-4000-8000-000000000001', $utf8)
    [IO.File]::WriteAllText((Join-Path $folder '00000000-0000-4000-8000-000000000001.jsonl'), $record, $utf8)
    Assert-Equal 'разговор найден' (& $newPass $old) $true
    [IO.File]::WriteAllText($sessionFile, '00000000-0000-4000-8000-000000000002', $utf8)
    Assert-Equal 'новая сессия ещё молчит' (& $newPass $old) $false
    [IO.File]::WriteAllText((Join-Path $folder '00000000-0000-4000-8000-000000000002.jsonl'), $record, $utf8)
    Assert-Equal 'папки не менялись — снова их не обходят' (& $newPass $old) $false
    & $missAgo 50
    Assert-Equal 'минута не вышла — тоже' (& $newPass $old) $false
    & $missAgo 61
    Assert-Equal 'время папки не сдвинулось — разговор виден через минуту' (& $newPass $old) $true
    [IO.File]::WriteAllText($sessionFile, '00000000-0000-4000-8000-000000000003', $utf8)
    $null = & $newPass $old
    [IO.File]::WriteAllText((Join-Path $folder '00000000-0000-4000-8000-000000000003.jsonl'), $record, $utf8)
    & $missAgo -600
    Assert-Equal 'часы перевели назад — «нет» из будущего не держится' (& $newPass $old) $true
    Assert-Equal 'отметка — в UTC: перевод местного времени её не трогает' $script:projectsStamp.Value.Kind 'Utc'

    $target = Join-Path $root 'elsewhere'
    $link = Join-Path $projects 'linked'
    New-Item -ItemType Directory -Force -Path $target | Out-Null
    New-Item -ItemType Junction -Path $link -Value $target | Out-Null
    try {
        [IO.File]::WriteAllText($sessionFile, '00000000-0000-4000-8000-000000000004', $utf8)
        [IO.File]::WriteAllText((Join-Path $target '00000000-0000-4000-8000-000000000004.jsonl'), $record, $utf8)
        Assert-Equal 'папка проекта по ссылке — такая же папка' (& $newPass $old) $true
    }
    finally { [IO.Directory]::Delete($link) }

    [IO.File]::WriteAllText($sessionFile, '00000000-0000-4000-8000-000000000005', $utf8)
    $null = & $newPass $old
    [IO.File]::WriteAllText((Join-Path $folder '00000000-0000-4000-8000-000000000005.jsonl'), $record, $utf8)
    Assert-Equal 'в папке появился файл — разговор виден на ближайшем проходе' (& $newPass (Get-Date)) $true

    Write-Host 'Два файла у одной сессии (перенос папки оставляет старую копию):' -ForegroundColor Cyan
    $twin = '00000000-0000-4000-8000-000000000006'
    $newFolder = Join-Path $projects 'z'
    New-Item -ItemType Directory -Force -Path $newFolder | Out-Null
    $oldFile = Join-Path $folder "$twin.jsonl"
    $newFile = Join-Path $newFolder "$twin.jsonl"
    $put = { param($Path, $Text, $MinutesAgo) [IO.File]::WriteAllText($Path, $Text, $utf8); [IO.File]::SetLastWriteTimeUtc($Path, [DateTime]::UtcNow.AddMinutes(-$MinutesAgo)) }
    $settle = { foreach ($path in @($folder, $newFolder)) { [IO.Directory]::SetLastWriteTime($path, $old) }; $script:projectsStamp = $null }
    $seen = { $script:projectsStamp = $null; $path = Find-AgentTranscript $agentDir $projects; $(if ($path -eq $newFile) { 'новый' } elseif ($path -eq $oldFile) { 'старый' } else { "$path" }) }
    [IO.File]::WriteAllText($sessionFile, $twin, $utf8)
    & $put $oldFile $record 600
    & $settle
    Assert-Equal 'копии ещё нет' (& $seen) 'старый'
    & $put $newFile ($record + $record) 1
    [IO.Directory]::SetLastWriteTime($newFolder, (Get-Date).AddMinutes(-1))
    Assert-Equal 'найденное помнится десять секунд' (& $seen) 'старый'
    $script:transcriptCache[$agentDir].CheckedAt = [DateTime]::UtcNow.AddSeconds(-11)
    Assert-Equal 'копия появилась при живом старом файле — взят записанный последним' (& $seen) 'новый'
    [IO.File]::SetLastWriteTimeUtc($oldFile, [DateTime]::UtcNow)
    Assert-Equal 'пишут снова в прежний — видно сразу' (& $seen) 'старый'
    & $put $oldFile $record 600
    & $settle
    $script:transcriptCache = @{}
    Assert-Equal 'старая копия раньше по алфавиту — не разговор' (& $seen) 'новый'
    $same = [DateTime]::UtcNow.AddMinutes(-5)
    foreach ($path in @($oldFile, $newFile)) { [IO.File]::SetLastWriteTimeUtc($path, $same) }
    Assert-Equal 'записаны в один миг — больший' (& $seen) 'новый'
    Remove-Item -LiteralPath $newFile
    Assert-Equal 'файл пропал — найден оставшийся' (& $seen) 'старый'
}
finally { if (-not (Remove-TestTempDir $root)) { $script:failed++ } }

Write-Host 'Помощники сессии (session-helpers.ps1), то же — в tests/test-claude-shared-facts.mjs:' -ForegroundColor Cyan
$root = New-TestTempDir 'ac-helpers'
try {
    $env:USERPROFILE = $root
    $agentDir = Join-Path $root 'a'
    $transcript = Join-Path $root '.claude\projects\p\00000000-0000-4000-8000-000000000001.jsonl'
    $folder = ($transcript -replace '\.jsonl$', '') + '\subagents'
    $helper = Join-Path $folder 'agent-a1.jsonl'
    foreach ($dir in @($agentDir, $folder)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    [IO.File]::WriteAllText((Join-Path $agentDir 'session.id'), '00000000-0000-4000-8000-000000000001', $utf8)
    $line = { param($Type, $Block, $SecondsAgo, $Extra = '') ('{{"type":"{0}","timestamp":"{1}"{2},"message":{{"content":[{{"type":"{3}","text":"x"}}]}}}}' -f $Type, [DateTime]::UtcNow.AddSeconds(-$SecondsAgo).ToString('o'), $Extra, $Block) + "`n" }
    $script:transcriptCache = @{}
    $script:activityCache = @{}
    $script:helperSessions = @{}
    $startedAt = (Get-Date).AddHours(-1)
    # Пять секунд между взглядами прошли.
    $look = { foreach ($entry in $script:helperSessions.Values) { $entry.LookedAt = [DateTime]::UtcNow.AddSeconds(-6) }; $seen = Get-ClaudeAgentActivity $agentDir $startedAt; '{0}|{1}' -f [bool]$seen.Busy, [bool]$seen.Helpers }
    [IO.File]::WriteAllText($transcript, (& $line 'assistant' 'text' 600), $utf8)
    Assert-Equal 'помощников нет' (& $look) 'False|False'
    [IO.File]::WriteAllText($helper, (& $line 'assistant' 'tool_use' 120), $utf8)
    Assert-Equal 'помощник появился и работает' (& $look) 'True|True'
    Assert-Equal 'ответ помнится пять секунд' ([bool](Get-ClaudeAgentActivity $agentDir $startedAt).Helpers) $true
    Assert-Equal 'новый процесс — прежний помощник не держит' ([bool](Get-ClaudeAgentActivity $agentDir ((Get-Date).AddMinutes(-1))).Busy) $false
    [IO.File]::AppendAllText($helper, (& $line 'user' 'tool_result' 5 ',"toolEndsTurn":true'), $utf8)
    Assert-Equal 'сдал работу — сессия ещё не записала его итог' (& $look) 'True|True'
    [IO.File]::AppendAllText($transcript, (& $line 'assistant' 'text' 1), $utf8)
    Assert-Equal 'ответила — ждать нечего' (& $look) 'False|False'
    $nested = Join-Path $folder 'workflows\wf_1\agent-b1.jsonl'
    New-Item -ItemType Directory -Force -Path (Split-Path $nested -Parent) | Out-Null
    [IO.File]::WriteAllText($nested, (& $line 'assistant' 'tool_use' 2), $utf8)
    Assert-Equal 'помощник сценария — в папке запуска' (& $look) 'True|True'
    [IO.File]::WriteAllText($nested, (& $line 'assistant' 'tool_use' 1801), $utf8)
    Assert-Equal 'молчит дольше срока — завис' (& $look) 'False|False'
    [IO.File]::WriteAllText((Join-Path $folder 'agent-c1.jsonl'), (& $line 'assistant' 'text' 900), $utf8)
    $lock = [IO.File]::Open((Join-Path $folder 'agent-c1.jsonl'), 'Open', 'ReadWrite', 'None')
    try { Assert-Equal 'журнал занят и прежде не читан — агент занят' (& $look) 'True|True' }
    finally { $lock.Dispose() }
    Assert-Equal 'освободился — прочитан' (& $look) 'False|False'
    # Папка, которую не прочесть: ссылка, чья цель пропала.
    $gone = Join-Path $root 'gone'
    $broken = Join-Path $folder 'broken'
    New-Item -ItemType Directory -Path $gone | Out-Null
    New-Item -ItemType Junction -Path $broken -Value $gone | Out-Null
    Remove-Item -LiteralPath $gone
    try {
        [IO.File]::WriteAllText($nested, (& $line 'assistant' 'tool_use' 2), $utf8)
        Assert-Equal 'одна папка не читается — помощник из другой виден' (& $look) 'True|True'
    }
    finally { [IO.Directory]::Delete($broken) }
}
finally { if (-not (Remove-TestTempDir $root)) { $script:failed++ } }

Write-Host 'Строку одного агента не собрать — остальные на месте:' -ForegroundColor Cyan
function Get-ClaudeStatusRow($Bot, [int]$AgentIndex, $MemorySnapshot, $ChildIndex) {
    if ($script:rowBroken -eq $Bot.Dir) { throw 'папка закрыта' }
    return [pscustomobject]@{ Индекс = $AgentIndex; Key = "claude:$($Bot.Dir)"; StateCode = 'idle'; ProcessId = $Bot.Pid; Dir = $Bot.Dir }
}
$Once = $true
$script:codexBots = @(); $script:secretaryBots = @(); $script:lockHeldSince = @{}; $script:agentSeenAt = @{}; $script:supervisorProblems = @{}
$script:latestRows = @(); $script:rowBroken = ''
$script:claudeBots = @([pscustomobject]@{ Dir = 'a'; Pid = 31; Enabled = $true }, [pscustomobject]@{ Dir = 'b'; Pid = 32; Enabled = $true })
$script:fakeProcesses = @{}
foreach ($id in 31, 32) { $script:fakeProcesses[$id] = [pscustomobject]@{ ProcessId = $id; ParentProcessId = 1; Name = 'claude.exe'; CommandLine = ''; CreationDate = (Get-Date).AddHours(-1); WorkingSetSize = [long]0; PrivatePageCount = [long]0 } }
$pass = { @(Get-AgentStatusRows | ForEach-Object { '{0}={1}{2}{3}' -f $_.Key, $_.StateCode, $(if ($_.Stale) { ' прежняя' }), $(if ($_.Problem) { " $($_.Problem)" }) }) -join '; ' }
$script:rowBroken = 'a'
$script:supervisorLogLines.Clear()
Assert-Equal 'прошлой строки нет — строка с причиной' (& $pass) 'claude:a=closed папка закрыта; claude:b=idle'
$null = & $pass
Assert-Equal 'повтор в журнал не пишется' $script:supervisorLogLines.Count 1
$script:rowBroken = ''
$script:latestRows = @(Get-AgentStatusRows)
Assert-Equal 'собралась — обычная строка' (& $pass) 'claude:a=idle; claude:b=idle'
$script:rowBroken = 'a'
Assert-Equal 'есть прошлая — она и остаётся' (& $pass) 'claude:a=idle прежняя; claude:b=idle'
$script:fakeProcesses[31].CreationDate = Get-Date
Assert-Equal 'номер достался другому процессу — прошлой строке не верят' (& $pass) 'claude:a=closed папка закрыта; claude:b=idle'
Assert-Equal 'новый сбой — новая запись в журнале' $script:supervisorLogLines.Count 2
. (Get-RealFunction 'Get-ClaudeStatusRow')
$script:latestRows = @(); $Once = $false

Write-Host 'Транскрипт, занятый другой программой:' -ForegroundColor Cyan
$root = New-TestTempDir 'ac-busy-transcript'
try {
    $env:USERPROFILE = $root
    $agentDir = Join-Path $root 'a'
    $transcript = Join-Path $root '.claude\projects\p\00000000-0000-4000-8000-000000000001.jsonl'
    foreach ($dir in @($agentDir, (Split-Path $transcript -Parent))) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    [IO.File]::WriteAllText((Join-Path $agentDir 'session.id'), '00000000-0000-4000-8000-000000000001', $utf8)
    [IO.File]::WriteAllText($transcript, '{"type":"assistant","message":{"content":[{"type":"text","text":"x"}]}}' + "`n", $utf8)
    $script:transcriptCache = @{}
    $script:activityCache = @{}
    $lock = [IO.File]::Open($transcript, 'Open', 'ReadWrite', 'None')
    try { Assert-Equal 'прежнего ответа нет — «работает», а не «простаивает»' ([bool](Get-ClaudeAgentActivity $agentDir).Busy) $true }
    finally { $lock.Dispose() }
    Assert-Equal 'освободился — прочитан' ([bool](Get-ClaudeAgentActivity $agentDir).Busy) $false
    [IO.File]::AppendAllText($transcript, '{"type":"user","message":{"content":"y"}}' + "`n", $utf8)
    $lock = [IO.File]::Open($transcript, 'Open', 'ReadWrite', 'None')
    try { Assert-Equal 'снова занят — прежний ответ' ([bool](Get-ClaudeAgentActivity $agentDir).Busy) $false }
    finally { $lock.Dispose() }
    Assert-Equal 'и он не запомнен как новый' ([bool](Get-ClaudeAgentActivity $agentDir).Busy) $true
    [IO.File]::WriteAllText($transcript, '{"type":"assistant","message":{"content":[{"type":"text","text":"x"}]}}' + "`n", $utf8)
    $null = Get-ClaudeAgentActivity $agentDir
    $next = $transcript -replace '1\.jsonl$', '2.jsonl'
    [IO.File]::WriteAllText($next, '{"type":"user","message":{"content":"y"}}' + "`n", $utf8)
    [IO.File]::WriteAllText((Join-Path $agentDir 'session.id'), '00000000-0000-4000-8000-000000000002', $utf8)
    $lock = [IO.File]::Open($next, 'Open', 'ReadWrite', 'None')
    try { Assert-Equal 'новая сессия занята — ответ прежней не годится' ([bool](Get-ClaudeAgentActivity $agentDir).Busy) $true }
    finally { $lock.Dispose() }

    Write-Host 'Лимит подписки: «не узнал» — не «не лимит»:' -ForegroundColor Cyan
    $script:nodeCalls = 0
    $script:nodeAnswer = ''
    function node { $script:nodeCalls++; $global:LASTEXITCODE = $(if ($script:nodeAnswer) { 0 } else { 1 }); $script:nodeAnswer }
    [IO.File]::WriteAllText($next, '{"type":"assistant","timestamp":"2026-12-01T10:00:00.000Z","isApiErrorMessage":true,"message":{"content":[]}}' + "`n", $utf8)
    Assert-Equal 'node не ответил — обычный обрыв' (Get-ClaudeAgentActivity $agentDir).StallKind 'transient'
    $null = Get-ClaudeAgentActivity $agentDir
    Assert-Equal 'и сразу он снова не запускается' $script:nodeCalls 1
    $script:activityCache[$agentDir].LimitRetryAt = (Get-Date).AddSeconds(-1)
    $script:nodeAnswer = '{"at":"2026-12-01T10:00:00.000Z","until":"2099-01-01T00:00:00.000Z"}'
    Assert-Equal 'пауза прошла — спрошен снова, лимит узнан' (Get-ClaudeAgentActivity $agentDir).StallKind 'limit'
    [IO.File]::AppendAllText($next, '{"type":"cost-state"}' + "`n", $utf8)
    $script:nodeAnswer = ''
    Assert-Equal 'служебная запись после того же обрыва — ответ прежний' (Get-ClaudeAgentActivity $agentDir).StallKind 'limit'
    Assert-Equal 'и node ради неё не запускается' $script:nodeCalls 2
    Remove-Item function:node
    $missing = Get-ClaudeTranscriptLimit $next
    Assert-Equal 'настоящий ответ «не лимит» известен' ('{0}|{1}' -f $missing.Known, $missing.Limit) 'True|'
    $lock = [IO.File]::Open($next, 'Open', 'ReadWrite', 'None')
    try { Assert-Equal 'занятый файл — «не узнал»' (Get-ClaudeTranscriptLimit $next).Known $false }
    finally { $lock.Dispose() }
}
finally { if (-not (Remove-TestTempDir $root)) { $script:failed++ } }
foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed) -ForegroundColor $(if ($failed) { 'Red' } else { 'Green' })
if ($failed) { exit 1 }
