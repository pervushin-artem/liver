# Жизненный цикл агента на стороне супервизора Windows (panel\launch-all.ps1), то, что
# должно совпадать со службой Linux и macOS (console-core/service):
# - сон гасит роутер чатов Claude («сессия на чат») мягко — просьбой router\stop.request,
#   как мост Codex, а не убийством дерева посреди хода;
# - задание по расписанию, к которому агент не поднимается, не повторяет запуск каждый тик
#   цикла и говорит об отказе один раз;
# - цикл супервизора не держит процессор: тик без экрана — 250 мс, проверки тика без
#   конвейеров, отсутствие токена не читается с диска на каждом тике.
# Функции берутся из launch-all.ps1 разбором AST: целиком файл подключить нельзя — он при
# загрузке поднимает пульт.
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path $PSScriptRoot -Parent
. (Join-Path $repoRoot 'panel\i18n.ps1')
Set-PanelLanguageOverride 'ru'

$failed = 0
$passed = 0
function Assert-True([string]$Name, [bool]$Condition, [string]$Details = '') {
    if ($Condition) { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}{1}" -f $Name, $(if ($Details) { ": $Details" } else { '' })) -ForegroundColor Red }
}

function Import-PanelFunction([string]$File, [string[]]$Names) {
    $tokens = $null; $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $repoRoot $File), [ref]$tokens, [ref]$errors)
    foreach ($name in $Names) {
        $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
        if (-not $fn) { throw "в $File не найдена функция $name — тест устарел вместе с панелью" }
        . ([scriptblock]::Create($fn.Extent.Text))
        Set-Item -Path "function:global:$name" -Value (Get-Item "function:$name").ScriptBlock
    }
}
. (Join-Path $repoRoot 'panel\engines.ps1')   # функции панели решают по таблице движков (Get-RowEngine)
Import-PanelFunction 'panel\launch-all.ps1' @('Stop-AgentFromRow', 'Invoke-ScheduleDelivery', 'Test-RowAlive', 'Test-AnyRowAlive', 'Get-SupervisorTickMilliseconds', 'Get-AgentToken')
Import-PanelFunction 'panel\agent-config.ps1' @('Write-Utf8NoBomAtomic')

$root = Join-Path ([IO.Path]::GetTempPath()) ('ac-lifecycle-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $root | Out-Null
try {
    Write-Host 'Сон гасит роутер чатов мягко:' -ForegroundColor Cyan
    $script:killed = @()
    function global:Stop-AgentTree([int]$RootProcessId) { $script:killed += $RootProcessId }
    function global:Get-ProcessSnapshot { return @{ ById = @{ 4242 = [pscustomobject]@{ ProcessId = 4242; ParentProcessId = 1; Name = 'node.exe' } } } }
    $dir = Join-Path $root 'chat-bot'
    New-Item -ItemType Directory -Force -Path (Join-Path $dir 'router') | Out-Null
    $row = [pscustomobject]@{ Провайдер = 'Claude'; Бот = 'chat-bot'; Dir = $dir; ProcessId = 4242; ProcessIds = @(4242); ChatRouter = $true }
    Stop-AgentFromRow $row -Drain
    $request = Join-Path $dir 'router\stop.request'
    Assert-True 'роутеру — просьба router\stop.request (drain)' ((Test-Path -LiteralPath $request) -and ([IO.File]::ReadAllText($request) -like 'drain *'))
    Assert-True 'дерево роутера не убито: начатые ходы доводятся' ($script:killed.Count -eq 0) ($script:killed -join ',')
    Remove-Item -LiteralPath $request -Force
    Stop-AgentFromRow $row
    Assert-True 'кнопка «Остановить» (без -Drain) гасит сразу' (($script:killed -join ',') -eq '4242' -and -not (Test-Path -LiteralPath $request))
    $script:killed = @()
    $shared = [pscustomobject]@{ Провайдер = 'Claude'; Бот = 'shared'; Dir = $dir; ProcessId = 4242; ProcessIds = @(4242); ChatRouter = $false }
    Stop-AgentFromRow $shared -Drain
    Assert-True 'общий режим Windows: сон гасит сессию, как раньше (решение «простаивает» принято панелью)' (($script:killed -join ',') -eq '4242' -and -not (Test-Path -LiteralPath $request))

    Write-Host 'Задание по расписанию, к которому агент не поднимается:' -ForegroundColor Cyan
    $scheduleGiveUpMinutes = 15
    $scheduleRelaunchSeconds = 90
    $script:starts = 0
    function global:Start-AgentFromRow($Row) { $script:starts++; throw 'замок держит другой экземпляр' }
    function global:Send-AgentPrompt($Row, [string]$Prompt) { throw 'не должен вызываться' }
    $down = [pscustomobject]@{ Бот = 'sched'; Dir = 'C:\x\sched'; ProcessId = 0; Статус = 'спит' }
    $script:schedulePending = @{ 'C:\x\sched|job' = @{ Dir = 'C:\x\sched'; Job = @{ Prompt = 'x' }; Since = (Get-Date); LaunchedAt = $null; StartFailed = $false } }
    $first = Invoke-ScheduleDelivery @($down)
    $second = Invoke-ScheduleDelivery @($down)
    Assert-True 'отказ не повторяется каждый тик' ($script:starts -eq 1) "запусков: $($script:starts)"
    Assert-True 'попытка отмечена и при отказе' ($null -ne $script:schedulePending['C:\x\sched|job'].LaunchedAt)
    Assert-True 'отказ сказан с причиной' ($first -like '*sched*замок держит другой экземпляр*') $first
    Assert-True 'второй тик молчит' (-not $second) $second
    $script:schedulePending['C:\x\sched|job'].LaunchedAt = (Get-Date).AddSeconds(-100)
    $third = Invoke-ScheduleDelivery @($down)
    Assert-True 'через 90 с — новая попытка' ($script:starts -eq 2)
    Assert-True 'тот же отказ второй раз не объявляется' (-not $third) $third

    Write-Host 'Цикл супервизора не держит процессор:' -ForegroundColor Cyan
    Assert-True 'без экрана тик 250 мс' ((Get-SupervisorTickMilliseconds $true) -eq 250)
    Assert-True 'с экраном 100 мс: клавиши не запаздывают' ((Get-SupervisorTickMilliseconds $false) -eq 100)
    $source = [IO.File]::ReadAllText((Join-Path $repoRoot 'panel\launch-all.ps1'))
    Assert-True 'цикл спит столько, сколько велит Get-SupervisorTickMilliseconds' ($source -match 'Start-Sleep -Milliseconds \$tickMilliseconds' -and $source -notmatch 'Start-Sleep -Milliseconds 50\s')
    Assert-True 'включённые строки считаются один раз на тик' (([regex]::Matches($source, 'Get-ActiveRows \$rows')).Count -eq 1)
    Assert-True 'живой агент есть' (Test-AnyRowAlive @([pscustomobject]@{ ProcessId = 0 }, [pscustomobject]@{ ProcessId = 7 }))
    Assert-True 'живых нет' (-not (Test-AnyRowAlive @([pscustomobject]@{ ProcessId = 0 })))
    Assert-True 'пустой список' (-not (Test-AnyRowAlive @()))

    $script:agentTokens = @{}
    $script:agentTokenMissAt = @{}
    $script:tokenReads = 0
    $script:tokenOnDisk = ''
    function global:Read-AgentBotToken([string]$Dir) { $script:tokenReads++; return $script:tokenOnDisk }
    $null = Get-AgentToken 'C:\x\no-token'
    $null = Get-AgentToken 'C:\x\no-token'
    $null = Get-AgentToken 'C:\x\no-token'
    Assert-True 'нет токена — файл не перечитывается на каждом тике' ($script:tokenReads -eq 1) "чтений: $($script:tokenReads)"
    $script:tokenOnDisk = '123:ABC'
    $script:agentTokenMissAt['C:\x\no-token'] = (Get-Date).AddSeconds(-61)
    Assert-True 'через минуту — перечитывается и находит токен' ((Get-AgentToken 'C:\x\no-token') -eq '123:ABC' -and $script:tokenReads -eq 2)
    $null = Get-AgentToken 'C:\x\no-token'
    Assert-True 'найденный токен — из памяти' ($script:tokenReads -eq 2)
}
finally {
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed) -ForegroundColor $(if ($failed) { 'Red' } else { 'Green' })
if ($failed) { exit 1 }
