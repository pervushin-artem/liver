# Разлогин Codex должен быть виден В ПАНЕЛИ, а не только в окне моста.
#
# 12.08.2026: мост Codex выглядел живым и «простаивающим», панель показывала его
# исправным, а на деле каждая задача упиралась в отозванный токен обновления. Оператор
# узнал об этом, только написав боту и получив в ответ ошибку. Проверки ниже — про то,
# что панель различает это состояние.
#
# Функции достаются из кода супервизора разбором AST: launch-all.ps1 целиком подключить нельзя —
# при загрузке он ПОДНИМАЕТ агентов. Проверяется код панели, а не его копия.
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
$panelDir = Join-Path (Split-Path $PSScriptRoot -Parent) 'panel'
. (Join-Path $panelDir 'agent-status.ps1')   # Get-SupervisorPolicy: срок лимита без срока в отказе

$failed = 0
$passed = 0

function Assert-True([string]$Name, [bool]$Condition, [string]$Details = '') {
    if ($Condition) {
        $script:passed++
        Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green
    }
    else {
        $script:failed++
        Write-Host ("  ПРОВАЛ {0}{1}" -f $Name, $(if ($Details) { ": $Details" } else { '' })) -ForegroundColor Red
    }
}

$ast = Get-SupervisorAst (Split-Path $PSScriptRoot -Parent)
$repoRoot = Split-Path $PSScriptRoot -Parent
foreach ($name in @('Get-CodexAgentState', 'Test-CodexAgentBusy', 'Test-CodexAuthFailure', 'Test-UsageLimitActive', 'ConvertTo-UtcStamp', 'Get-UsageLimitUntil', 'Get-CodexUsageLimit', 'Get-ClaudeTranscriptLimit', 'Get-CodexChatsState', 'Get-AccessGuardRowKey')) {
    $fn = $ast.Find({ param($node)
        $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name
    }, $true)
    if (-not $fn) { throw "в коде супервизора не найдена функция $name — тест устарел вместе с панелью" }
    . ([scriptblock]::Create($fn.Extent.Text))
}

function New-AgentDir([string]$StateJson) {
    $dir = Join-Path ([IO.Path]::GetTempPath()) ("codex-test-{0}" -f [guid]::NewGuid())
    New-Item -ItemType Directory -Path (Join-Path $dir 'state') -Force | Out-Null
    if ($null -ne $StateJson) {
        [IO.File]::WriteAllText((Join-Path $dir 'state\state.json'), $StateJson, (New-Object Text.UTF8Encoding $false))
    }
    return $dir
}

$idle = '{"updateOffset":1,"threadId":"t","initialized":true,"activeTurnId":null,"lastCompletedTurnId":"x","authFailure":null}'
$busy = '{"updateOffset":1,"threadId":"t","initialized":true,"activeTurnId":"turn-1","lastCompletedTurnId":null,"authFailure":null}'
# Форма отказа снята с живого сообщения оператора (12.08.2026).
$revoked = '{"updateOffset":1,"threadId":"t","initialized":true,"activeTurnId":null,"lastCompletedTurnId":"x","authFailure":{"at":"2026-08-12T04:00:00.000Z","message":"Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again."}}'

Write-Host 'Состояние Codex по state.json:' -ForegroundColor Cyan
$dirs = @()
try {
    $d = New-AgentDir $idle;    $dirs += $d
    Assert-True 'обычный простой -> разлогина нет' (-not (Test-CodexAuthFailure $d))
    Assert-True 'обычный простой -> не занят'      (-not (Test-CodexAgentBusy $d))

    $d = New-AgentDir $busy;    $dirs += $d
    Assert-True 'идёт ход -> занят'                (Test-CodexAgentBusy $d)
    Assert-True 'идёт ход -> разлогина нет'        (-not (Test-CodexAuthFailure $d))
    # Как служба Linux и macOS (activityOf): ход начинается или ждёт в очереди — тоже работа.
    $d = New-AgentDir '{"activeTurnId":null,"startingInput":{"chatId":"1"}}'; $dirs += $d
    Assert-True 'ход начинается -> занят'           (Test-CodexAgentBusy $d)
    $d = New-AgentDir '{"activeTurnId":null,"queuedInputs":[{"chatId":"1"}]}'; $dirs += $d
    Assert-True 'ход в очереди -> занят'            (Test-CodexAgentBusy $d)
    $d = New-AgentDir '{"activeTurnId":null,"startingInput":null,"queuedInputs":[]}'; $dirs += $d
    Assert-True 'пустая очередь -> не занят'        (-not (Test-CodexAgentBusy $d))

    $d = New-AgentDir $revoked; $dirs += $d
    Assert-True 'отозванный токен -> разлогин виден' (Test-CodexAuthFailure $d)
    # Ключевое: без этого признака панель показала бы «простаивает» — то есть соврала.
    Assert-True 'отозванный токен -> формально не занят' (-not (Test-CodexAgentBusy $d))

    $d = New-AgentDir $null;    $dirs += $d
    Assert-True 'нет state.json -> не падаем, разлогина нет' (-not (Test-CodexAuthFailure $d))

    $d = New-AgentDir '{ битый json';  $dirs += $d
    Assert-True 'битый state.json -> не падаем'      (-not (Test-CodexAuthFailure $d))

    # Лимит подписки ChatGPT (usageLimit, codex-bridge/bridge.mjs): «ЛИМИТ», а не «простаивает».
    $iso = { param($t) $t.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ') }
    $now = Get-Date
    $future = & $iso $now.AddHours(1)
    $d = New-AgentDir ('{"activeTurnId":null,"usageLimit":{"at":"' + (& $iso $now) + '","until":"' + $future + '","message":"You''ve hit your usage limit."}}'); $dirs += $d
    $limit = Get-CodexUsageLimit $d
    Assert-True 'лимит до срока -> виден' ($null -ne $limit)
    Assert-True 'лимит -> срок в снимок ISO' ((Get-UsageLimitUntil $limit) -eq $future) (Get-UsageLimitUntil $limit)
    $d = New-AgentDir ('{"usageLimit":{"at":"' + (& $iso $now.AddHours(-3)) + '","until":"' + (& $iso $now.AddMinutes(-1)) + '"}}'); $dirs += $d
    Assert-True 'срок прошёл -> лимита нет' ($null -eq (Get-CodexUsageLimit $d))
    $d = New-AgentDir ('{"usageLimit":{"at":"' + (& $iso $now.AddHours(-1)) + '","until":null}}'); $dirs += $d
    Assert-True 'срок неизвестен, отказ час назад -> лимит' ($null -ne (Get-CodexUsageLimit $d))
    Assert-True 'срок неизвестен -> в снимке null' ($null -eq (Get-UsageLimitUntil (Get-CodexUsageLimit $d)))
    $d = New-AgentDir ('{"usageLimit":{"at":"' + (& $iso $now.AddHours(-7)) + '","until":null}}'); $dirs += $d
    Assert-True 'срок неизвестен, отказ 7 ч назад -> снят' ($null -eq (Get-CodexUsageLimit $d))
    $d = New-AgentDir $idle; $dirs += $d
    Assert-True 'без usageLimit -> лимита нет' ($null -eq (Get-CodexUsageLimit $d))

    # «Сессия на чат» у моста Codex: худшее из чатов; лимит подписки общий — по state.usageLimit,
    # даже если ни один чат прошлого запуска его не показывает.
    $router = [pscustomobject]@{ chats = @([pscustomobject]@{ state = 'working' }, [pscustomobject]@{ state = 'idle' }) }
    $d = New-AgentDir $idle; $dirs += $d
    Assert-True 'чаты: худшее — работает' ((Get-CodexChatsState $router $d).State -eq 'working')
    $d = New-AgentDir ('{"usageLimit":{"at":"' + (& $iso $now) + '","until":"' + $future + '"}}'); $dirs += $d
    $chats = Get-CodexChatsState $router $d
    Assert-True 'чаты без отметки лимита, state.usageLimit действует -> ЛИМИТ' ($chats.State -eq 'limit') $chats.State
    Assert-True 'чаты: срок лимита — из state.json' ((Get-UsageLimitUntil $chats.Limit) -eq $future)
    $paused = [pscustomobject]@{ chats = @([pscustomobject]@{ state = 'loop-paused' }) }
    Assert-True 'пауза петли важнее лимита' ((Get-CodexChatsState $paused $d).State -eq 'loop-paused')
    $asking = [pscustomobject]@{ chats = @([pscustomobject]@{ state = 'working' }, [pscustomobject]@{ state = 'permission-wait' }) }
    Assert-True 'чат ждёт разрешения -> ЖДЁТ РАЗРЕШЕНИЯ, как у службы Linux и macOS' ((Get-CodexChatsState $asking $d).State -eq 'permission-wait') (Get-CodexChatsState $asking $d).State
    $limited = [pscustomobject]@{ chats = @([pscustomobject]@{ state = 'limit'; limitUntil = $future }) }
    Assert-True 'чат «ЛИМИТ» -> срок из статуса' ((Get-CodexChatsState $limited $d).Limit.until -eq $future)

    # Строка неодобренных профилей чатов — строка своего агента: Codex — codex-registry, Claude — claude.
    Assert-True 'профили чатов агента Codex -> строка codex-registry' ((Get-AccessGuardRowKey ([pscustomobject]@{ kind = 'claude-chats'; id = 'cx'; rowKind = 'codex-registry' })) -eq 'codex-registry:cx')
    Assert-True 'профили чатов агента Claude -> строка claude' ((Get-AccessGuardRowKey ([pscustomobject]@{ kind = 'claude-chats'; id = 'cl'; rowKind = 'claude' })) -eq 'claude:cl')
    Assert-True 'прежний guard-cli без rowKind -> claude' ((Get-AccessGuardRowKey ([pscustomobject]@{ kind = 'claude-chats'; id = 'cl' })) -eq 'claude:cl')
    Assert-True 'общий список -> свой вид' ((Get-AccessGuardRowKey ([pscustomobject]@{ kind = 'codex-registry'; id = 'cx' })) -eq 'codex-registry:cx')

    # Claude: лимит и срок по транскрипту разбирает node — тот же разбор, что у службы Linux и macOS.
    $transcript = Join-Path $d 'session.jsonl'
    $record = '{"type":"assistant","timestamp":"' + (& $iso $now) + '","error":"rate_limit","isApiErrorMessage":true,"message":{"content":[{"type":"text","text":"You''ve hit your limit · resets 4:30pm (Europe/Berlin)"}]}}'
    [IO.File]::WriteAllText($transcript, $record + "`n", (New-Object Text.UTF8Encoding $false))
    $claudeLimit = Get-ClaudeTranscriptLimit $transcript
    Assert-True 'транскрипт Claude «hit your limit» -> лимит со сроком' ($claudeLimit -and $claudeLimit.until -and (Test-UsageLimitActive $claudeLimit)) ([string]$claudeLimit.until)
    [IO.File]::WriteAllText($transcript, ($record -replace 'You''ve hit your limit · resets 4:30pm \(Europe/Berlin\)', 'API Error: 429') + "`n", (New-Object Text.UTF8Encoding $false))
    Assert-True 'транскрипт Claude «API Error: 429» -> не лимит' ($null -eq (Get-ClaudeTranscriptLimit $transcript))
}
finally {
    foreach ($d in $dirs) { if (-not (Remove-TestTempDir $d)) { $script:failed++ } }
}

Write-Host ''
if ($failed -gt 0) {
    Write-Host ("ПРОВАЛЕНО: {0}, пройдено: {1}" -f $failed, $passed) -ForegroundColor Red
    exit 1
}
Write-Host ("Все проверки пройдены: {0}" -f $passed) -ForegroundColor Green
exit 0
