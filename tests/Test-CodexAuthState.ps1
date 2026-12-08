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
foreach ($name in @('Get-CodexAgentState', 'Test-CodexAgentBusy', 'Test-CodexAuthFailure')) {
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
