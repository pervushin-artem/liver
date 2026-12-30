# Пути каталогов агентов на стороне PowerShell (panel\agent-config.ps1) — то же, что
# stateDir / stateDirOrProblem / otherStateDirs в console-core: id агента и проекта
# проверяются в самом построителе пути; агент с негодным проектом, вписанным в config.json
# руками, сломан один — супервизор, изоляция соседей и проверка установщика идут дальше,
# и ни один путь не уходит за пределы корня агентов.
# Всё — во временной папке с раскладкой по проектам (liver-data.json, layout 2): живые
# данные не трогаются.
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path $PSScriptRoot -Parent

$failed = 0
$passed = 0
function Assert-True([string]$Name, [bool]$Condition, [string]$Details = '') {
    if ($Condition) { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}{1}" -f $Name, $(if ($Details) { ": $Details" } else { '' })) -ForegroundColor Red }
}

$root = Join-Path ([IO.Path]::GetTempPath()) ('ac-paths-' + [guid]::NewGuid().ToString('N'))
$envNames = @('USERPROFILE', 'AGENT_CONSOLE_HOME', 'AGENT_CONSOLE_CLAUDE_CHANNELS', 'AGENT_CONSOLE_CODEX_CHANNELS', 'AGENT_CONSOLE_SECRETARY_HOME')
$saved = @{}
foreach ($name in $envNames) { $saved[$name] = [Environment]::GetEnvironmentVariable($name) }
try {
    # Профиль — временный: папка Liver ищется в нём (Desktop\Liver\data), а своя папка
    # установки (рядом с программой) при чужом USERPROFILE не берётся.
    $env:USERPROFILE = $root
    $data = Join-Path $root 'Desktop\Liver\data'
    $env:AGENT_CONSOLE_HOME = Join-Path $data 'panel'
    $env:AGENT_CONSOLE_SECRETARY_HOME = Join-Path $root 'secretary'
    $env:AGENT_CONSOLE_CLAUDE_CHANNELS = $null
    $env:AGENT_CONSOLE_CODEX_CHANNELS = $null
    New-Item -ItemType Directory -Force -Path $env:AGENT_CONSOLE_HOME | Out-Null
    $utf8 = New-Object Text.UTF8Encoding $false
    [IO.File]::WriteAllText((Join-Path $data 'liver-data.json'), '{"layout": 2}', $utf8)
    $work = Join-Path $root 'work-alpha'
    New-Item -ItemType Directory -Force -Path $work | Out-Null
    $config = [ordered]@{
        projects = @([ordered]@{ id = 'alpha'; name = 'Alpha'; workDir = $work; isolated = $true })
        agents   = @(
            [ordered]@{ id = 'good'; engine = 'claude'; project = 'alpha' },
            [ordered]@{ id = 'bad'; engine = 'claude'; project = '..\..\x' },
            [ordered]@{ id = 'cx'; engine = 'codex'; project = 'alpha' },
            [ordered]@{ id = 'badcx'; engine = 'codex'; project = '../x' })
    }
    [IO.File]::WriteAllText((Join-Path $env:AGENT_CONSOLE_HOME 'config.json'), (ConvertTo-Json -InputObject $config -Depth 5), $utf8)

    . (Join-Path $repoRoot 'panel\agent-config.ps1')
    . (Join-Path $repoRoot 'panel\agent-status.ps1')
    $projects = Join-Path $data 'projects'
    $registry = Read-AgentConsoleConfig
    $good = @($registry.Agents | Where-Object Id -eq 'good')[0]
    $bad = @($registry.Agents | Where-Object Id -eq 'bad')[0]
    $badProblem = Get-PanelText 'registry.agent.bad_project' @{ name = 'bad'; project = (ConvertTo-Json -InputObject '..\..\x' -Compress) }

    Write-Host 'Построитель пути проверяет id:' -ForegroundColor Cyan
    Assert-True 'годный проект — каталог в своём проекте' ((Get-AgentStateDir $good) -eq (Join-Path $projects 'alpha\good')) (Get-AgentStateDir $good)
    $thrown = ''
    try { $null = Get-AgentStateDir $bad } catch { $thrown = $_.Exception.Message }
    Assert-True 'негодный проект — исключение с причиной, а не путь' ($thrown -eq $badProblem) $thrown
    $thrown = ''
    try { $null = Get-ClaudeAgentStateDir 'bad' } catch { $thrown = $_.Exception.Message }
    Assert-True 'проект из реестра (без явного) проверяется так же' ($thrown -eq $badProblem) $thrown
    foreach ($id in @('..\x', '..', 'a/b', 'CON')) {
        $thrown = ''
        try { $null = Get-AgentStateDirIn 'claude' $id 'alpha' } catch { $thrown = $_.Exception.Message }
        # Тот же ключ, что у stateDir в console-core\paths.mjs (tests/test-move-to-projects.mjs).
        Assert-True "негодный id агента «$id» — исключение registry.agent.bad_id" ($thrown -and $thrown -eq (Get-PanelText 'registry.agent.bad_id' @{ name = (ConvertTo-Json -InputObject $id -Compress) })) $thrown
    }

    Write-Host 'Каталог или причина:' -ForegroundColor Cyan
    $found = Get-AgentStateDirOrProblem 'claude' 'bad' '..\..\x'
    Assert-True 'сломанный — без пути, с причиной' ($null -eq $found.StateDir -and $found.Problem -eq $badProblem) $found.Problem
    $found = Get-AgentStateDirOrProblem 'codex' 'cx' 'alpha'
    Assert-True 'годный — путь без причины' ($found.StateDir -eq (Join-Path $projects 'alpha\cx') -and -not $found.Problem)

    Write-Host 'Соседи закрывают все возможные места сломанного:' -ForegroundColor Cyan
    New-Item -ItemType Directory -Force -Path (Join-Path $projects 'alpha\bad'), (Join-Path $projects '_outside\bad'), (Join-Path $projects 'alpha\good') | Out-Null
    $others = @(Get-OtherAgentStateDirs $bad | Sort-Object)
    Assert-True 'каталог с его id в каждом проекте, и только внутри корня' (($others -join '|') -eq ((@((Join-Path $projects '_outside\bad'), (Join-Path $projects 'alpha\bad')) | Sort-Object) -join '|')) ($others -join '|')
    Assert-True 'годный сосед — один свой каталог' ((@(Get-OtherAgentStateDirs $good) -join '|') -eq (Join-Path $projects 'alpha\good'))
    $parts = $null; $thrown = ''
    try { $parts = Get-ProjectIsolationParts $registry 'good' } catch { $thrown = $_.Exception.Message }
    Assert-True 'изоляция соседа не падает из-за сломанного агента' (-not $thrown) $thrown
    Assert-True 'возможные каталоги сломанного закрыты соседу' ($parts -and @($parts.Foreign | Where-Object { $_.Path -eq (Join-Path $projects '_outside\bad') }).Count -eq 1)
    $thrown = ''
    try { $null = Get-CodexIsolationPlan $registry 'cx' } catch { $thrown = $_.Exception.Message }
    Assert-True 'план изоляции Codex (каталоги токенов всех агентов) не падает' (-not $thrown) $thrown
    $thrown = ''
    try { $null = Get-ProjectIsolationParts $registry 'bad' } catch { $thrown = $_.Exception.Message }
    Assert-True 'собственный расчёт сломанного по-прежнему отказывает' ($thrown -eq $badProblem) $thrown

    Write-Host 'Супервизор: сломан только этот агент:' -ForegroundColor Cyan
    $errors = $null
    $ast = Get-SupervisorAst (Split-Path $PSScriptRoot -Parent) ([ref]$errors)
    foreach ($name in @('Get-ClaudeBotsFromConfig', 'Get-CodexBotsFromConfig', 'New-BrokenAgentRow', 'Get-ActiveRows', 'Invoke-PanelAction', 'New-PanelActionResult', 'Start-AgentFromRow', 'Format-AgentModelCell')) {
        $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
        if (-not $fn) { throw "в коде супервизора нет функции $name — тест устарел вместе с панелью" }
        . ([scriptblock]::Create($fn.Extent.Text))
    }
    # Ступень рассуждения в ячейке «Модель» — у любого движка со шкалой (engines.json), а не только у Codex.
    Assert-True 'ступень Claude — в ячейке модели' ((Format-AgentModelCell 'claude' 'Opus 5.6' 'max') -eq 'Opus 5.6 · max')
    Assert-True 'ступень Codex — так же' ((Format-AgentModelCell 'codex' 'GPT' 'high') -eq 'GPT · high')
    Assert-True 'движок без шкалы — без ступени' ((Format-AgentModelCell 'local' 'qwen' 'high') -eq 'qwen')
    Assert-True 'ступень не из шкалы движка — без неё' ((Format-AgentModelCell 'claude' 'Opus 5.6' 'ultra') -eq 'Opus 5.6')
    $codexRoot = Join-Path $root 'no-legacy-codex'
    $codexLauncher = Join-Path $repoRoot 'agents\codex\launch.ps1'
    $claudeBots = @(Get-ClaudeBotsFromConfig $registry)
    $codexBots = @(Get-CodexBotsFromConfig $registry)
    Assert-True 'оба агента Claude в списке' (($claudeBots.Dir -join ',') -eq 'good,bad') ($claudeBots.Dir -join ',')
    Assert-True 'у годного — каталог, у сломанного — причина' ($claudeBots[0].StateDir -eq (Join-Path $projects 'alpha\good') -and -not $claudeBots[0].Problem -and $null -eq $claudeBots[1].StateDir -and $claudeBots[1].Problem -eq $badProblem)
    $badCx = @($codexBots | Where-Object Name -eq 'badcx')[0]
    Assert-True 'оба агента Codex в списке, сломанный без каталога' ($codexBots.Count -eq 2 -and $badCx -and $null -eq $badCx.Dir -and $badCx.Problem) (($codexBots | ForEach-Object { "$($_.Name)=$($_.Dir)" }) -join ',')
    $row = New-BrokenAgentRow 1 'claude' 'bad' 'role' $true '..\..\x' $badProblem
    Assert-True 'строка сломанного — «закрыт», без путей' ($row.StateCode -eq 'closed' -and $null -eq $row.Dir -and $row.Key -eq 'claude:bad')
    Assert-True 'сон, расписание и таймеры строку не видят' (@(Get-ActiveRows @($row)).Count -eq 0)
    foreach ($action in @('start', 'stop', 'restart', 'wake')) {
        $result = Invoke-PanelAction $action $row '' @($row)
        Assert-True "действие «$action» — отказ с причиной" ($result -and -not $result.Ok -and $result.Message -eq $badProblem) $(if ($result) { $result.Message } else { 'нет ответа' })
    }
    # Действие флота (выход, «проверить», сон) выбранная строка сломанного агента не блокирует.
    $fleet = Invoke-PanelAction 'refresh' $row '' @($row)
    Assert-True 'действие флота при выбранном сломанном агенте — не отказ его причиной' (-not $fleet -or $fleet.Message -ne $badProblem)
    $thrown = ''
    try { Start-AgentFromRow $row } catch { $thrown = $_.Exception.Message }
    Assert-True 'запуск в обход действия тоже отказывает' ($thrown -eq $badProblem) $thrown

    Write-Host 'Нечитаемый реестр не разбирается заново на каждый вопрос:' -ForegroundColor Cyan
    [IO.File]::WriteAllText((Join-Path $env:AGENT_CONSOLE_HOME 'config.json'), '{"agents": [', $utf8)
    $first = ''; $second = ''
    try { $null = Get-RegisteredAgentProject 'good' } catch { $first = $_.Exception.Message }
    try { $null = Get-RegisteredAgentProject 'good' } catch { $second = $_.Exception.Message }
    Assert-True 'испорченный реестр — исключение, а не пустой проект' ($first -and $first -eq $second) "$first / $second"
    Assert-True 'разбор помнится по дате файла' ([string]$script:agentProjects.Error -eq $first)

    Write-Host 'Уборка временной папки (tests\helpers\TestTemp.ps1):' -ForegroundColor Cyan
    # Лаунчер в -DryRun переходит в рабочую папку агента внутри временной; из такой папки
    # PowerShell не удаляет ничего, и тест оставлял её в %TEMP%.
    $probe = New-TestTempDir 'ac-paths-probe'
    $inner = Join-Path $probe 'work\Рабочая папка'
    New-Item -ItemType Directory -Force -Path $inner | Out-Null
    [IO.File]::WriteAllText((Join-Path $inner 'f.txt'), 'x')
    $before = Get-Location
    Set-Location -LiteralPath $inner
    $plain = $true
    try { Remove-Item -LiteralPath $probe -Recurse -Force -ErrorAction Stop } catch { $plain = $false }
    Assert-True 'негатив-контроль: из своей текущей папки Remove-Item не удаляет' ((-not $plain) -and (Test-Path -LiteralPath (Join-Path $inner 'f.txt')))
    Assert-True 'Remove-TestTempDir убирает папку, в которой стоит набор' ((Remove-TestTempDir $probe) -and -not (Test-Path -LiteralPath $probe))
    Assert-True 'и уводит текущее место из неё' (-not (Get-Location).ProviderPath.StartsWith($probe, [StringComparison]::OrdinalIgnoreCase))
    Set-Location -LiteralPath $before
    Assert-True 'нет папки — нечего убирать' (Remove-TestTempDir $probe)
}
finally {
    foreach ($name in $envNames) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
    if (-not (Remove-TestTempDir $root)) { $script:failed++ }
}

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed) -ForegroundColor $(if ($failed) { 'Red' } else { 'Green' })
if ($failed) { exit 1 }
