# Разлогин Codex должен быть виден В ПАНЕЛИ, а не только в окне моста.
#
# 12.08.2026: мост Codex выглядел живым и «простаивающим», панель показывала его
# исправным, а на деле каждая задача упиралась в отозванный токен обновления. Оператор
# узнал об этом, только написав боту и получив в ответ ошибку. Проверки ниже — про то,
# что панель различает это состояние.
#
# Функции достаются из launch-all.ps1 разбором AST: целиком его подключить нельзя —
# при загрузке он ПОДНИМАЕТ агентов. Проверяется код панели, а не его копия.
$panelDir = Join-Path (Split-Path $PSScriptRoot -Parent) 'panel'
$launchAll = Join-Path $panelDir 'launch-all.ps1'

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

$ast = [System.Management.Automation.Language.Parser]::ParseFile($launchAll, [ref]$null, [ref]$null)
$repoRoot = Split-Path $PSScriptRoot -Parent
foreach ($name in @('Get-CodexAgentState', 'Test-CodexAgentBusy', 'Test-CodexAuthFailure', 'Test-UsageLimitActive', 'ConvertTo-UtcStamp', 'Get-UsageLimitUntil', 'Get-CodexUsageLimit', 'Get-ClaudeTranscriptLimit')) {
    $fn = $ast.Find({ param($node)
        $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name
    }, $true)
    if (-not $fn) { throw "в launch-all.ps1 не найдена функция $name — тест устарел вместе с панелью" }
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
    foreach ($d in $dirs) { Remove-Item -LiteralPath $d -Recurse -Force -ErrorAction SilentlyContinue }
}

Write-Host ''
if ($failed -gt 0) {
    Write-Host ("ПРОВАЛЕНО: {0}, пройдено: {1}" -f $failed, $passed) -ForegroundColor Red
    exit 1
}
Write-Host ("Все проверки пройдены: {0}" -f $passed) -ForegroundColor Green
exit 0
