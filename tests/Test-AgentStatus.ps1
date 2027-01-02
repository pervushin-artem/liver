# Состояние агентов и команды веб-панели — сторона супервизора, исполнением.
#
# Связка «супервизор ↔ веб» — файлы: снимок runtime\status.json и команды
# runtime\commands. Здесь проверяется то, что легко сломать незаметно: снимок
# с одним агентом обязан остаться МАССИВОМ (конвейер ConvertTo-Json развернул
# бы его в объект, и веб показал бы пустой флот), просроченная или чужая
# команда не исполняется, «с какого времени» считается по коду, а не по подписи.
. (Join-Path $PSScriptRoot 'helpers\StrictCommands.ps1')
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
$repoRoot = Split-Path $PSScriptRoot -Parent
# Тексты проверяются по-русски: язык панели закреплён, а не взят из settings.json машины.
Set-PanelLanguageOverride 'ru'

$failed = 0
$passed = 0
function Assert-Equal([string]$Name, $Actual, $Expected) {
    if ("$Actual" -eq "$Expected") { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}: ждали '{1}', получили '{2}'" -f $Name, $Expected, $Actual) -ForegroundColor Red }
}

$temp = New-TestTempDir 'ac-status'
$savedHome = $env:AGENT_CONSOLE_HOME
try {
    Write-Host 'Каталог состояний:' -ForegroundColor Cyan
    Assert-Equal 'подпись из каталога' (Get-AgentStateLabel 'idle') 'простаивает'
    Assert-Equal 'подпись со счётчиком' (Get-AgentStateLabel 'api-stall' @(2, 3)) 'СБОЙ API 2/3'
    Assert-Equal 'дубль' (Get-AgentStateLabel 'duplicate' @(2)) 'ДУБЛЬ x2'
    $threw = $false
    try { Get-AgentStateLabel 'опечатка' | Out-Null } catch { $threw = $true }
    Assert-Equal 'неизвестный код — исключение, а не «закрыт»' $threw $true
    Assert-Equal 'цвет консоли из каталога' (Get-AgentStateConsoleColor 'api-stall') 'Magenta'

    Write-Host 'Последнее сообщение — из разговора, а не по дате файла:' -ForegroundColor Cyan
    # Агенту не писали месяцами, а дату файла сдвинула не беседа: «17 дн назад» было бы неправдой.
    $tr = Join-Path $temp 'transcript.jsonl'
    $lines = @(
        '{"type":"user","timestamp":"2026-09-01T10:00:00.000Z","message":{}}',
        '{"type":"assistant","timestamp":"2026-09-01T10:05:00.000Z","message":{}}',
        '{"type":"system","timestamp":"2026-11-06T08:00:00.000Z"}',
        '{"type":"file-history-snapshot","snapshot":{}}'
    )
    [IO.File]::WriteAllText($tr, ($lines -join "`n") + "`n", (New-Object Text.UTF8Encoding $false))
    [IO.File]::SetLastWriteTime($tr, (Get-Date))
    $last = Get-TranscriptLastMessageTime $tr
    Assert-Equal 'берётся последняя реплика user/assistant' $last.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm') '2026-09-01T10:05'
    [IO.File]::AppendAllText($tr, '{"type":"user","timestamp":"2026-11-20T12:00:00.000Z","message":{}}' + "`n")
    Assert-Equal 'новое сообщение видно сразу (кэш по размеру файла)' (Get-TranscriptLastMessageTime $tr).ToUniversalTime().ToString('yyyy-MM-dd') '2026-11-20'
    $plain = Join-Path $temp 'plain.jsonl'
    [IO.File]::WriteAllText($plain, '{"x":1}' + "`n")
    [IO.File]::SetLastWriteTime($plain, [datetime]'2026-10-10T10:00:00')
    Assert-Equal 'реплик нет — дата файла, как раньше' (Get-TranscriptLastMessageTime $plain).ToString('yyyy-MM-dd') '2026-10-10'

    Write-Host '«Без канала» не мигает:' -ForegroundColor Cyan
    # Плагин Telegram переподключается за секунды — тревога на это мигала у
    # агента на входящем сообщении. Тревога — только затяжная потеря.
    $lost = @{}
    $c0 = [datetime]'2026-11-23T10:00:00'
    Assert-Equal 'канал есть — не тревога' (Test-ChannelLossConfirmed $lost 'a' $true $c0) $false
    Assert-Equal 'канал пропал только что — не тревога' (Test-ChannelLossConfirmed $lost 'a' $false $c0.AddSeconds(1)) $false
    Assert-Equal 'нет канала 20 с — ещё не тревога' (Test-ChannelLossConfirmed $lost 'a' $false $c0.AddSeconds(21)) $false
    Assert-Equal 'нет канала 30 с — тревога' (Test-ChannelLossConfirmed $lost 'a' $false $c0.AddSeconds(31)) $true
    Assert-Equal 'канал вернулся — тревога снята' (Test-ChannelLossConfirmed $lost 'a' $true $c0.AddSeconds(32)) $false
    Assert-Equal 'новый провал считается заново' (Test-ChannelLossConfirmed $lost 'a' $false $c0.AddSeconds(40)) $false
    Assert-Equal 'агенты считаются порознь' (Test-ChannelLossConfirmed $lost 'b' $false $c0.AddSeconds(70)) $false

    Write-Host 'Клавиши:' -ForegroundColor Cyan
    Assert-Equal 'Enter у живого — стоп' (Resolve-ConsoleKeyAction 'Enter' $true) 'stop'
    Assert-Equal 'Enter у неживого — запуск' (Resolve-ConsoleKeyAction 'Spacebar' $false) 'start'
    Assert-Equal 'W — будильник' (Resolve-ConsoleKeyAction 'W' $true) 'wake'
    Assert-Equal 'незнакомая клавиша — ничего' ([string](Resolve-ConsoleKeyAction 'F5' $true)) ''

    Write-Host 'С какого времени:' -ForegroundColor Cyan
    # История агента — подменой: тест не читает журналы машины.
    $noHistory = { param($id) $null }
    $tracker = New-AgentStateTracker
    $t0 = [datetime]'2026-10-31T10:00:00'
    $row = [pscustomobject]@{ Key = 'claude:a'; StateCode = 'api-stall' }
    Update-AgentStateTracker $tracker @($row) $t0 $noHistory
    Assert-Equal 'первое наблюдение без фактов — начало неизвестно, а не время запуска панели' ($null -eq $tracker['claude:a'].Since) $true
    Assert-Equal 'первое наблюдение — приблизительно' $tracker['claude:a'].Approx $true
    Update-AgentStateTracker $tracker @($row) $t0.AddMinutes(1) $noHistory
    Assert-Equal 'тот же код — время не появляется задним числом' ($null -eq $tracker['claude:a'].Since) $true
    $row.StateCode = 'idle'
    Update-AgentStateTracker $tracker @($row) $t0.AddMinutes(2) $noHistory
    Assert-Equal 'смена кода — новое время' $tracker['claude:a'].Since $t0.AddMinutes(2)
    Assert-Equal 'смена кода — точное' $tracker['claude:a'].Approx $false

    # После перезапуска панели агент простаивает с последнего хода (не раньше запуска его
    # процесса), а не со времени перезапуска.
    $fresh = New-AgentStateTracker
    $boot = [datetime]'2026-12-29T09:10:00'
    $idleRow = [pscustomobject]@{ Key = 'claude:r'; StateCode = 'idle'; LastActivity = $boot.AddHours(-2); ProcessStartedAt = $boot.AddDays(-2) }
    $wokenRow = [pscustomobject]@{ Key = 'claude:w'; StateCode = 'idle'; LastActivity = $boot.AddHours(-2); ProcessStartedAt = $boot.AddMinutes(-5) }
    $sleepRow = [pscustomobject]@{ Key = 'codex:s'; StateCode = 'sleeping' }
    $startRow = [pscustomobject]@{ Key = 'claude:st'; StateCode = 'starting'; LastActivity = $boot.AddHours(-3); ProcessStartedAt = $boot.AddDays(-1) }
    $askedFor = @()
    $history = { param($id) $script:askedFor += $id; if ($id -eq 's') { @{ State = 'sleeping'; Time = '2026-12-29T03:00:00.000Z' } } else { $null } }
    Update-AgentStateTracker $fresh @($idleRow, $wokenRow, $sleepRow, $startRow) $boot $history
    Assert-Equal 'простой — с последнего хода' $fresh['claude:r'].Since $boot.AddHours(-2)
    Assert-Equal 'и это точное время, без «~»' $fresh['claude:r'].Approx $false
    Assert-Equal 'разбуженный — с подъёма процесса, не с давнего хода' $fresh['claude:w'].Since $boot.AddMinutes(-5)
    Assert-Equal 'спит — с записи истории о сне' (ConvertTo-IsoTime $fresh['codex:s'].Since) '2026-12-29T03:00:00.000Z'
    Assert-Equal 'историю спрашиваем только там, где она что-то скажет' ($askedFor -join ',') 's'
    $startRow.StateCode = 'idle'
    Update-AgentStateTracker $fresh @($startRow) $boot.AddSeconds(10) $history
    Assert-Equal '«запускается» на первом тике не сдвигает простой на сейчас' $fresh['claude:st'].Since $boot.AddHours(-3)

    Write-Host 'Общие случаи с Node (tests/fixtures/state-since-cases.json):' -ForegroundColor Cyan
    $cases = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'fixtures\state-since-cases.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
    $caseNow = (ConvertTo-UtcMoment $cases.now).ToLocalTime()
    foreach ($case in @($cases.cases)) {
        $catalogEntry = $script:agentStates[[string]$case.state]
        $class = $(if ($catalogEntry -and $catalogEntry.history) { [string]$catalogEntry.history } else { '' })
        $caseHistory = $(if ($case.history) { @{ State = [string]$case.history.state; Time = [string]$case.history.time } } else { $null })
        $got = Get-AgentFirstSightSince ([string]$case.state) $class $caseNow $case.lastActivity $case.processStart $caseHistory
        Assert-Equal $case.name ('{0}|{1}' -f (ConvertTo-IsoTime $got.At), $got.Approx) ('{0}|{1}' -f $(if ($case.at) { ConvertTo-IsoTime (ConvertTo-UtcMoment $case.at) } else { '' }), [bool]$case.approx)
    }
    # Следующий взгляд при известной прежней записи — Update-AgentStateTracker, как nextSince у Node.
    foreach ($case in @($cases.transitions)) {
        $knownAt = $(if ($case.known.at) { (ConvertTo-UtcMoment $case.known.at).ToLocalTime() } else { $null })
        $caseTracker = @{ 'claude:t' = [pscustomobject]@{ Code = [string]$case.known.state; Since = $knownAt; Approx = [bool]$case.known.approx } }
        $caseRow = [pscustomobject]@{ Key = 'claude:t'; Kind = 'claude'; StateCode = [string]$case.state; LastActivity = $case.lastActivity; ProcessStartedAt = $case.processStart }
        Update-AgentStateTracker $caseTracker @($caseRow) $caseNow { param($id) throw 'история при известной записи не читается' }
        $got = $caseTracker['claude:t']
        Assert-Equal $case.name ('{0}|{1}|{2}' -f $got.Code, (ConvertTo-IsoTime $got.Since), $got.Approx) ('{0}|{1}|{2}' -f $case.state, (ConvertTo-IsoTime (ConvertTo-UtcMoment $case.at)), [bool]$case.approx)
    }

    Write-Host 'Снимок:' -ForegroundColor Cyan
    $rows = @([pscustomobject]@{ Key = 'claude:a'; Kind = 'claude'; Бот = 'a'; Роль = 'r'; Модель = 'Sonnet 5.5'; Project = 'p'; StateCode = 'idle'
        Статус = 'простаивает'; LastActivity = $t0; ProcessId = 42; ПамятьМб = 600; RootIds = @(41, 42); Disabled = $false; ВнеВкладки = $false })
    $snapshot = ConvertTo-AgentStatusSnapshot $rows $tracker ([pscustomobject]@{ Pid = 7; Mode = 'headless'; StartedAt = $t0; Now = $t0; SleepEnabled = $true; Notice = '' })
    $path = Join-Path $temp 'runtime\status.json'
    Write-AgentStatusSnapshot $path $snapshot
    $raw = [IO.File]::ReadAllText($path)
    Assert-Equal 'без BOM' ([int]$raw[0] -ne 0xFEFF) $true
    $back = $raw | ConvertFrom-Json
    Assert-Equal 'один агент — всё равно массив' ($raw -match '"agents":\[\{') $true
    Assert-Equal 'код состояния в снимке' $back.agents[0].state 'idle'
    Assert-Equal 'подпись в снимке' $back.agents[0].label 'простаивает'
    Assert-Equal 'время в UTC ISO' $back.agents[0].lastActivity ($t0.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ'))
    $fields = @($back.agents[0].PSObject.Properties.Name) -join ','
    Assert-Equal 'набор полей агента в снимке — равенством' $fields 'key,kind,name,role,model,project,state,label,since,sinceApprox,lastActivity,pid,memoryMb,rootPids,disabled,outsideTab,chats,limit'
    Assert-Equal 'корни дерева процессов — числами' (@($back.agents[0].rootPids) -join ',') '41,42'
    Assert-Equal 'без корней — пустой массив, а не null' ($raw -match '"rootPids":\[') $true
    Assert-Equal 'не лимит — limit null' ($null -eq $back.agents[0].limit) $true
    $unknownBack = (ConvertTo-AgentStatusSnapshot @([pscustomobject]@{ Key = 'claude:u'; Kind = 'claude'; Бот = 'u'; StateCode = 'working'; Статус = 'работает' }) @{ 'claude:u' = [pscustomobject]@{ Code = 'working'; Since = $null; Approx = $true } } ([pscustomobject]@{ Pid = 7; Mode = 'headless'; StartedAt = $t0; Now = $t0 }) | ConvertTo-Json -Depth 6) | ConvertFrom-Json
    Assert-Equal 'начало неизвестно — since null, а не время запуска супервизора' ($null -eq $unknownBack.agents[0].since) $true
    # Лимит подписки: срок и движок — для «Требуют внимания» веба (console-core/usage-limit.mjs).
    $limitRows = @([pscustomobject]@{ Key = 'codex:b'; Kind = 'codex'; Бот = 'b'; StateCode = 'limit'; Статус = 'ЛИМИТ'; ProcessId = 43; LimitUntil = '2026-12-28T01:09:00.000Z' })
    Assert-Equal 'строка без корней — пустой список' (@((ConvertTo-AgentStatusSnapshot $limitRows $tracker ([pscustomobject]@{ Pid = 7; Mode = 'headless'; StartedAt = $t0; Now = $t0 })).agents[0].rootPids).Count) 0
    $limitBack = (ConvertTo-AgentStatusSnapshot $limitRows $tracker ([pscustomobject]@{ Pid = 7; Mode = 'headless'; StartedAt = $t0; Now = $t0 }) | ConvertTo-Json -Depth 6) | ConvertFrom-Json
    Assert-Equal 'лимит — срок в снимке' ([string]$limitBack.agents[0].limit.until) '2026-12-28T01:09:00.000Z'
    Assert-Equal 'лимит — чей' $limitBack.agents[0].limit.engine 'codex'

    Write-Host 'Команды:' -ForegroundColor Cyan
    $commands = Join-Path $temp 'commands'
    New-Item -ItemType Directory -Force -Path $commands | Out-Null
    $now = Get-Date
    $iso = $now.ToUniversalTime().ToString('o')
    $write = { param($name, $body) [IO.File]::WriteAllText((Join-Path $commands $name), $body) }
    & $write 'aaaaaaaa01.json' ('{"action":"start","target":"claude:a","issuedAt":"' + $iso + '"}')
    & $write 'aaaaaaaa02.json' ('{"action":"format","issuedAt":"' + $iso + '"}')
    & $write 'aaaaaaaa03.json' ('{"action":"start","target":"claude:..\\x","issuedAt":"' + $iso + '"}')
    & $write 'aaaaaaaa04.json' ('{"action":"stop-all","issuedAt":"' + $now.AddMinutes(-5).ToUniversalTime().ToString('o') + '"}')
    & $write 'aaaaaaaa05.json' 'не json'
    & $write 'bad name!.json' '{}'
    & $write 'aaaaaaaa06.json.tmp-1' '{}'
    $read = @(Read-PanelCommands $commands $script:panelActions.Ids $now)
    Assert-Equal 'прочитаны все команды с верным именем' (($read | ForEach-Object { $_.Id }) -join ',') 'aaaaaaaa01,aaaaaaaa02,aaaaaaaa03,aaaaaaaa04,aaaaaaaa05'
    Assert-Equal 'исправная команда без ошибки' $read[0].Error ''
    Assert-Equal 'неизвестное действие' ($read[1].Error -like 'неизвестное действие*') $true
    Assert-Equal 'цель с путём отвергнута' $read[2].Error 'неверная цель'
    Assert-Equal 'просроченная не исполняется' $read[3].Error 'команда устарела и не исполнена'
    Assert-Equal 'мусор — ошибка, а не падение' $read[4].Error 'команда не разобрана'
    Assert-Equal 'забранные команды удалены, временный файл не тронут' ((@([IO.Directory]::GetFiles($commands) | ForEach-Object { [IO.Path]::GetFileName($_) }) | Sort-Object) -join ',') 'aaaaaaaa06.json.tmp-1,bad name!.json'

    # Предел значения — один на обе стороны очереди; самое длинное дело панели — с id агента в 64 знака.
    $longest = 'update:' + ('a' * 16) + ':claude:' + ('b' * 64) + ':' + ('c' * 40)
    & $write 'bbbbbbbb01.json' ('{"action":"liver","value":"' + $longest + '","issuedAt":"' + $iso + '"}')
    & $write 'bbbbbbbb02.json' ('{"action":"pause","value":"program:' + ('c' * 64) + '","issuedAt":"' + $iso + '"}')
    & $write 'bbbbbbbb03.json' ('{"action":"pause","value":"' + ('d' * ($script:panelActions.ValueMaxLength + 1)) + '","issuedAt":"' + $iso + '"}')
    $long = @(Read-PanelCommands $commands $script:panelActions.Ids $now)
    Assert-Equal 'дело панели с id в 64 знака — принято' ($long[0].Error + $long[0].Value) $longest
    Assert-Equal 'программа паузы в 64 знака — принята' $long[1].Error ''
    Assert-Equal 'длиннее предела — отказ' $long[2].Error 'слишком длинное значение'

    $results = Join-Path $temp 'results'
    Write-PanelCommandResult $results 'aaaaaaaa01' $true 'Запускаю a…'
    $result = [IO.File]::ReadAllText((Join-Path $results 'aaaaaaaa01.json')) | ConvertFrom-Json
    Assert-Equal 'ответ: успех' $result.ok $true
    Assert-Equal 'ответ: текст' $result.message 'Запускаю a…'

    Write-Host 'Один супервизор на реестр:' -ForegroundColor Cyan
    $env:AGENT_CONSOLE_HOME = ''
    Assert-Equal 'реестр по умолчанию — прежнее имя мьютекса' (Get-PanelMutexName) 'Local\AgentConsolePanel'
    $env:AGENT_CONSOLE_HOME = Join-Path $temp 'home'
    $other = Get-PanelMutexName
    Assert-Equal 'временный реестр — своё имя' ($other -like 'Local\AgentConsolePanel-*' -and $other.Length -gt 26) $true
    Assert-Equal 'имя устойчиво' (Get-PanelMutexName) $other

    Write-Host 'История: смена состояния — общий золотой набор с Node (tests/fixtures/agent-history-states.json):' -ForegroundColor Cyan
    $golden = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'fixtures\agent-history-states.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
    $goldenStart = (ConvertTo-UtcMoment $golden.start).ToLocalTime()
    $memory = @{}
    $step = 0
    foreach ($snapshotRows in @($golden.steps)) {
        $rows = @($snapshotRows | ForEach-Object { [pscustomobject]@{ Kind = [string]$_.kind; Key = ('{0}:{1}' -f $_.kind, $_.id); StateCode = [string]$_.state; LimitUntil = $(if ($_.until) { [string]$_.until } else { $null }) } })
        Update-AgentHistoryStates $memory $rows $goldenStart.AddSeconds($step * [int]$golden.stepSeconds)
        $step++
    }
    # params — равенством: имена и значения полей, лишнее поле (в том числе пустое) — расхождение.
    $describe = { param($params) (@($params.PSObject.Properties | Sort-Object Name | ForEach-Object { '{0}={1}' -f $_.Name, $_.Value }) -join ';') }
    foreach ($agent in @($golden.expected.PSObject.Properties)) {
        $file = Join-Path (Get-AgentHistoryDir) ($agent.Name + '.jsonl')
        $lines = @()
        if ([IO.File]::Exists($file)) { $lines = @([IO.File]::ReadAllLines($file, [Text.Encoding]::UTF8) | Where-Object { $_ } | ForEach-Object { $_ | ConvertFrom-Json }) }
        $want = @($agent.Value)
        Assert-Equal "история $($agent.Name): записей столько же" $lines.Count $want.Count
        for ($i = 0; $i -lt [math]::Min($lines.Count, $want.Count); $i++) {
            $wantTime = ConvertTo-IsoTime ($goldenStart.AddSeconds([int]$want[$i].step * [int]$golden.stepSeconds))
            Assert-Equal "история $($agent.Name), запись $i" ('{0}|{1}|{2}' -f $lines[$i].kind, $lines[$i].time, (& $describe $lines[$i].params)) ('state|{0}|{1}' -f $wantTime, (& $describe $want[$i].params))
            Assert-Equal "история $($agent.Name), запись $i — вид id" ([string]$lines[$i].id -cmatch '^[0-9a-z]{6,12}-[0-9a-f]{6}$') $true
        }
    }

    Write-Host 'Режим «сессия на чат» (docs/ЧАТЫ.md):' -ForegroundColor Cyan
    $agentDir = Join-Path $temp 'channels\chat-agent'
    New-Item -ItemType Directory -Force -Path (Join-Path $agentDir 'router'), (Join-Path $agentDir 'chats\dm-5') | Out-Null
    $statusFile = Join-Path $agentDir 'router\status.json'
    $fresh = [ordered]@{ pid = 4242; updatedAt = (Get-Date).ToUniversalTime().ToString('o'); chats = @(
        [ordered]@{ key = 'dm-5'; state = 'working'; lastActivity = '2026-11-02T10:00:00Z' },
        [ordered]@{ key = 'grp-7'; state = 'loop-paused'; lastActivity = '2026-11-02T11:30:00Z' }) }
    [IO.File]::WriteAllText($statusFile, (ConvertTo-Json -InputObject $fresh -Depth 5), (New-Object Text.UTF8Encoding $false))
    Assert-Equal 'статус роутера своего процесса и свежий — принят' ([bool](Read-ChatRouterStatus $agentDir 4242)) $true
    Assert-Equal 'статус чужого процесса — не принят' ([bool](Read-ChatRouterStatus $agentDir 4243)) $false
    $fresh.updatedAt = (Get-Date).ToUniversalTime().AddMinutes(-5).ToString('o')
    [IO.File]::WriteAllText($statusFile, (ConvertTo-Json -InputObject $fresh -Depth 5), (New-Object Text.UTF8Encoding $false))
    Assert-Equal 'статус пятиминутной давности — зависший роутер, не принят' ([bool](Read-ChatRouterStatus $agentDir 4242)) $false
    Assert-Equal 'последняя активность — самая свежая из чатов' ((Get-ChatRouterLastActivity ([pscustomobject]$fresh)).ToUniversalTime().ToString('HH:mm')) '11:30'

    $row = [pscustomobject]@{ Kind = 'claude'; Dir = $agentDir; Бот = 'chat-agent'; ProcessId = 0 }
    $ok = Send-ChatControl $row 'dm-5' 'resume-loop' 'пауза снята'
    $files = @(Get-ChildItem -LiteralPath (Join-Path $agentDir 'chats\dm-5\control') -Filter '*.json')
    Assert-Equal 'команда чату — файл в его control\' "$($ok.Ok)|$($files.Count)" 'True|1'
    Assert-Equal 'в файле — действие роутера' (([IO.File]::ReadAllText($files[0].FullName) | ConvertFrom-Json).action) 'resume-loop'
    Assert-Equal 'ключ чата чужого вида отвергнут' (Send-ChatControl $row 'dm-5\..\..' 'stop' 'x').Ok $false
    Assert-Equal 'несуществующий чат отвергнут' (Send-ChatControl $row 'grp-999' 'stop' 'x').Ok $false
    Assert-Equal 'движок без «сессии на чат» — отказ' (Send-ChatControl ([pscustomobject]@{ Kind = 'secretary'; Dir = $agentDir }) 'dm-5' 'stop' 'x').Ok $false

    # Мост Codex в «сессии на чат»: статус и чаты — в state\ каталога агента, тот же формат.
    $codexDir = Join-Path $temp 'codex\chat-codex'
    New-Item -ItemType Directory -Force -Path (Join-Path $codexDir 'state\router'), (Join-Path $codexDir 'state\chats\dm-5') | Out-Null
    $codexStatus = [ordered]@{ pid = 5151; updatedAt = (Get-Date).ToUniversalTime().ToString('o'); live = 1; maxLiveChats = 3; chats = @(
        [ordered]@{ key = 'dm-5'; state = 'limit'; profile = 'full'; limitUntil = '2026-12-27T12:00:00Z'; lastActivity = '2026-12-27T10:00:00Z' }) }
    [IO.File]::WriteAllText((Join-Path $codexDir 'state\router\status.json'), (ConvertTo-Json -InputObject $codexStatus -Depth 5), (New-Object Text.UTF8Encoding $false))
    $codexRead = Read-ChatRouterStatus $codexDir 5151 (Get-EngineInfo 'codex')
    Assert-Equal 'статус моста Codex принят по пути движка' "$([bool]$codexRead)|$(@($codexRead.chats)[0].state)" 'True|limit'
    Assert-Equal 'статус моста — не по пути Claude' ([bool](Read-ChatRouterStatus $codexDir 5151)) $false
    $codexRow = [pscustomobject]@{ Kind = 'codex'; Dir = $codexDir; Бот = 'chat-codex'; ProcessId = 0 }
    $okCodex = Send-ChatControl $codexRow 'dm-5' 'reset-context' 'заново'
    $codexFiles = @(Get-ChildItem -LiteralPath (Join-Path $codexDir 'state\chats\dm-5\control') -Filter '*.json')
    Assert-Equal 'команда чату Codex — в state\chats\<ключ>\control\' "$($okCodex.Ok)|$($codexFiles.Count)" 'True|1'
}
finally {
    $env:AGENT_CONSOLE_HOME = $savedHome
    if (-not (Remove-TestTempDir $temp)) { $script:failed++ }
}

Write-Host ''
if ($failed -gt 0) { Write-Host ("ПРОВАЛЕНО: {0}, пройдено: {1}" -f $failed, $passed) -ForegroundColor Red; exit 1 }
Write-Host ("Все проверки пройдены: {0}" -f $passed) -ForegroundColor Green
