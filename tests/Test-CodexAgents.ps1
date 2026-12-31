# Агенты Codex в реестре: чтение, изоляция проектов (план песочницы), общий
# лаунчер (-DryRun и отказы), узнавание живой сессии и строка в панели.
# Все пути — во временной папке: живое состояние оператора не трогается.

. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path $PSScriptRoot -Parent
. (Join-Path $repoRoot 'panel\agent-config.ps1')
. (Join-Path $repoRoot 'panel\agent-instance.ps1')
# Тексты проверяются по-русски: язык панели закреплён, а не взят из settings.json машины.
Set-PanelLanguageOverride 'ru'

$failed = 0
$passed = 0
function Assert-Equal([string]$Name, $Actual, $Expected) {
    if ("$Actual" -ceq "$Expected") { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}: ждали '{1}', получили '{2}'" -f $Name, $Expected, $Actual) -ForegroundColor Red }
}
function Assert-True([string]$Name, [bool]$Actual) { Assert-Equal $Name $Actual $true }
function Set-Sorted($Items) { return ((@($Items) | ForEach-Object { [IO.Path]::GetFullPath($_).TrimEnd('\').ToLowerInvariant() } | Sort-Object -Unique) -join ';') }

$root = New-TestTempDir 'ac-codex'
$saved = @{}
foreach ($name in @('AGENT_CONSOLE_HOME', 'AGENT_CONSOLE_CLAUDE_CHANNELS', 'AGENT_CONSOLE_CODEX_CHANNELS', 'AGENT_CONSOLE_SECRETARY_HOME', 'CODEX_HOME')) { $saved[$name] = [Environment]::GetEnvironmentVariable($name) }
$env:AGENT_CONSOLE_HOME = Join-Path $root 'home'
$env:AGENT_CONSOLE_CLAUDE_CHANNELS = Join-Path $root 'claude'
$env:AGENT_CONSOLE_CODEX_CHANNELS = Join-Path $root 'codex'
$env:AGENT_CONSOLE_SECRETARY_HOME = Join-Path $root 'secretary'
$env:CODEX_HOME = Join-Path $root 'codex-home'
$utf8 = New-Object Text.UTF8Encoding $false

function Write-Config($Object) { Write-Utf8NoBomAtomic (Get-AgentConsoleConfigPath) (ConvertTo-Json -InputObject $Object -Depth 8) }
function Set-Elevated([bool]$On) {
    New-Item -ItemType Directory -Force -Path $env:CODEX_HOME | Out-Null
    $text = $(if ($On) { "model = `"x`"`n[windows]`nsandbox = `"elevated`"`n" } else { "[windows]`nsandbox = `"unelevated`"`n" })
    [IO.File]::WriteAllText((Join-Path $env:CODEX_HOME 'config.toml'), $text, $utf8)
}

try {
    $workA = Join-Path $root 'work\alpha'; $workB = Join-Path $root 'work\beta'; $dataA = Join-Path $root 'data\alpha'
    New-Item -ItemType Directory -Force -Path $workA, $workB, $dataA | Out-Null
    $two = [ordered]@{
        projects = @(
            [ordered]@{ id = 'alpha'; workDir = $workA; dataDir = $dataA },
            [ordered]@{ id = 'beta'; workDir = $workB; isolated = $true }
        )
        agents = @(
            [ordered]@{ id = 'alpha-cx'; engine = 'codex'; project = 'alpha'; purpose = 'Художник'; role = 'картинки'; defaultModel = 'gpt-5.6-terra'; effort = 'medium'; sandbox = 'workspace-write'; networkAccess = $true },
            [ordered]@{ id = 'alpha-dev'; project = 'alpha'; purpose = 'Разработка' },
            [ordered]@{ id = 'beta-bot'; project = 'beta'; purpose = 'Бета' },
            [ordered]@{ id = 'beta-cx'; engine = 'codex'; project = 'beta'; purpose = 'Бета Codex' }
        )
    }
    Write-Config $two
    # Каталоги состояния существуют — "none" ставится только на существующее.
    foreach ($dir in @((Get-ClaudeAgentStateDir 'alpha-dev'), (Get-ClaudeAgentStateDir 'beta-bot'), (Get-CodexAgentStateDir 'alpha-cx'), (Get-CodexAgentStateDir 'beta-cx'), (Join-Path $root 'secretary\sec'))) {
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
    [IO.File]::WriteAllText((Join-Path $root 'secretary\sec\secretary.json'), (ConvertTo-Json @{ knowledgeDir = $workB }), $utf8)
    # Агент, уже перенесённый в реестр, со старым agent.json: его проект — из реестра.
    [IO.File]::WriteAllText((Join-Path (Get-CodexAgentStateDir 'beta-cx') 'agent.json'), (ConvertTo-Json @{ workspace = $workA }), $utf8)

    Write-Host 'Чтение реестра:' -ForegroundColor Cyan
    $config = Read-AgentConsoleConfig
    $cx = $config.Agents | Where-Object Id -eq 'alpha-cx'
    Assert-Equal 'поля Codex прочитаны' "$($cx.Engine)|$($cx.DefaultModel)|$($cx.Effort)|$($cx.Sandbox)|$($cx.NetworkAccess)|$($cx.ApprovalPolicy)|$($cx.AllowNoIsolation)" 'codex|gpt-5.6-terra|medium|workspace-write|True|never|False'
    $beta = $config.Agents | Where-Object Id -eq 'beta-cx'
    Assert-Equal 'умолчания Codex совпадают с ядром' "$($beta.DefaultModel)|$($beta.Effort)|$($beta.Sandbox)|$($beta.NetworkAccess)" 'gpt-6.2-sol|high|workspace-write|False'
    Assert-Equal 'каталог состояния Codex' (Get-AgentStateDir $cx) (Join-Path $env:AGENT_CONSOLE_CODEX_CHANNELS 'alpha-cx')

    Write-Host 'Запреты агента Claude видят агентов Codex реестра:' -ForegroundColor Cyan
    $claudeRules = Get-ProjectIsolationRules $config 'alpha-dev'
    $betaCxRule = ConvertTo-ClaudeRulePath (Get-CodexAgentStateDir 'beta-cx')
    Assert-True 'каталог Codex чужого проекта закрыт агенту Claude' ($claudeRules.Deny -contains "Read($betaCxRule/**)")
    Assert-True 'каталог Codex своего проекта открыт агенту Claude' (-not @($claudeRules.Deny | Where-Object { $_ -like ('*{0}/*' -f (ConvertTo-ClaudeRulePath (Get-CodexAgentStateDir 'alpha-cx'))) }))
    $betaRules = Get-ProjectIsolationRules $config 'beta-bot'
    # beta-cx лежит в проекте beta по РЕЕСТРУ, хотя его старый agent.json указывает
    # в alpha: агенту beta он свой.
    Assert-True 'проект перенесённого агента — из реестра, а не из старого agent.json' (-not @($betaRules.Deny | Where-Object { $_ -like "*$betaCxRule/*" }))

    Write-Host 'План изоляции Codex (elevated-песочница есть):' -ForegroundColor Cyan
    Set-Elevated $true
    $plan = Get-CodexIsolationPlan $config 'alpha-cx'
    Assert-True 'изоляция нужна (проектов два)' $plan.Needed
    Assert-Equal 'проблем нет' $plan.Problems.Count 0
    # То же считает console-core\isolation.mjs (Linux и macOS): права обязаны совпадать.
    $planNode = (& node (Join-Path $repoRoot 'tests\fixtures\isolation-dump.mjs') codex 'alpha-cx') | ConvertFrom-Json
    $flat = { param($entries) (@($entries | ForEach-Object { '{0}={1}' -f $_[0], $_[1] }) | Sort-Object) -join ';' }
    Assert-Equal 'права Codex: Node и PowerShell совпадают' (& $flat $planNode.profile.filesystem) (& $flat $plan.Profile.filesystem)
    Assert-Equal 'что остаётся читаемым, совпадает' ((@($planNode.readable) | Sort-Object) -join ';') ((@($plan.Readable) | Sort-Object) -join ';')
    Assert-Equal 'сеть и нужность изоляции совпадают' "$($planNode.profile.network)|$($planNode.needed)" "$($plan.Profile.network)|$($plan.Needed)"
    # Множества — равенством: лишний "none" отрезал бы чужую песочницу (проверено
    # исполнением, см. sandbox-profile.mjs), недостающий оставил бы токен открытым.
    $expectedDenied = @((Get-ClaudeAgentStateDir 'beta-bot'), (Get-ClaudeAgentStateDir 'alpha-dev'), (Get-AgentConsoleHome), (Join-Path $root 'secretary\sec'))
    $expectedDenied += @((Join-Path $env:USERPROFILE '.claude')) + @((Get-EngineSecretPaths).Dirs)   # папка Claude целиком и разговоры Codex: песочница закрывает только папки
    Assert-Equal 'запрет чтения ровно на токены Claude, секретаря, каталог консоли и вход движков' (Set-Sorted $plan.Denied) (Set-Sorted $expectedDenied)
    Assert-Equal 'чужой проект и чужой Codex — читаемы, но не на запись' (Set-Sorted $plan.Readable) (Set-Sorted @($workB, (Get-CodexAgentStateDir 'beta-cx')))
    $map = @{}
    foreach ($entry in $plan.Profile.filesystem) { $map[[string]$entry[0]] = [string]$entry[1] }
    Assert-Equal 'база :root = read' $map[':root'] 'read'
    Assert-Equal 'своя рабочая папка — запись' $map[$workA] 'write'
    Assert-Equal 'своя папка данных — запись' $map[$dataA] 'write'
    foreach ($dir in @($workA, $dataA)) { foreach ($name in @('.git', '.claude', '.codex', '.agents')) { Assert-Equal "$name в своей папке — только чтение" $map[(Join-Path $dir $name)] 'read' } }
    Assert-Equal 'из своего state\ на запись — только outbox' $map[(Join-Path (Get-CodexAgentStateDir 'alpha-cx') 'state\outbox')] 'write'
    Assert-Equal 'сам state\ — не на запись' $map.ContainsKey((Join-Path (Get-CodexAgentStateDir 'alpha-cx') 'state')) $false
    # Сам каталог агента — НЕ на запись: в нём access.json и token.dpapi, и править
    # свой список доступа агенту Codex нельзя так же, как агенту Claude.
    Assert-Equal 'свой каталог с access.json — не на запись' $map.ContainsKey((Get-CodexAgentStateDir 'alpha-cx')) $false
    Assert-Equal 'в профиле нет записи для чужого проекта (только чтение через :root)' $map.ContainsKey($workB) $false
    Assert-Equal 'сеть — из реестра' $plan.Profile.network $true

    Write-Host 'Проекты открыты друг другу (по умолчанию):' -ForegroundColor Cyan
    $two.projects[1].isolated = $false
    Write-Config $two
    $openPlan = Get-CodexIsolationPlan (Read-AgentConsoleConfig) 'alpha-cx'
    $openNode = (& node (Join-Path $repoRoot 'tests\fixtures\isolation-dump.mjs') codex 'alpha-cx') | ConvertFrom-Json
    Assert-Equal 'открытый проект: права Node и PowerShell совпадают' (& $flat $openNode.profile.filesystem) (& $flat $openPlan.Profile.filesystem)
    Assert-Equal 'открытый проект: запись без профиля совпадает' ((@($openNode.writableRoots) | Sort-Object) -join ';') ((@($openPlan.WritableRoots) | Sort-Object) -join ';')
    $openMap = @{}; foreach ($entry in $openPlan.Profile.filesystem) { $openMap[[string]$entry[0]] = [string]$entry[1] }
    Assert-Equal 'открытый проект — на запись' $openMap[$workB] 'write'
    Assert-Equal '.git открытого проекта — только чтение' $openMap[(Join-Path $workB '.git')] 'read'
    Assert-Equal 'токены Claude закрыты и так' $openMap[(Get-ClaudeAgentStateDir 'beta-bot')] 'none'
    Assert-True 'изолировать не от кого — не отказ' ((-not $openPlan.Needed) -and $openPlan.Problems.Count -eq 0)
    $two.projects[1].isolated = $true
    Write-Config $two

    Write-Host 'Когда изолировать нечем:' -ForegroundColor Cyan
    Set-Elevated $false
    $noElevated = Get-CodexIsolationPlan $config 'alpha-cx'
    Assert-True 'без elevated-песочницы — проблема, а не молчаливый запуск' ($noElevated.Problems.Count -eq 1 -and -not $noElevated.Profile)
    Set-Elevated $true
    $two.agents[0].sandbox = 'danger-full-access'
    Write-Config $two
    $danger = Get-CodexIsolationPlan (Read-AgentConsoleConfig) 'alpha-cx'
    Assert-True 'danger-full-access при двух проектах — проблема' ($danger.Problems.Count -eq 1 -and $danger.Problems[0] -match 'danger-full-access')
    $two.agents[0].sandbox = 'read-only'
    Write-Config $two
    $readOnly = Get-CodexIsolationPlan (Read-AgentConsoleConfig) 'alpha-cx'
    $roMap = @{}; foreach ($entry in $readOnly.Profile.filesystem) { $roMap[[string]$entry[0]] = [string]$entry[1] }
    Assert-Equal 'read-only: своё — только чтение' $roMap[$workA] 'read'
    $two.agents[0].sandbox = 'workspace-write'

    $one = [ordered]@{ projects = @([ordered]@{ id = 'alpha'; workDir = $workA }); agents = @([ordered]@{ id = 'alpha-cx'; engine = 'codex'; project = 'alpha'; sandbox = 'danger-full-access' }) }
    Write-Config $one
    $single = Get-CodexIsolationPlan (Read-AgentConsoleConfig) 'alpha-cx'
    Assert-True 'один проект + danger-full-access: проекты изолировать не от кого — не отказ' ((-not $single.Needed) -and (-not $single.Profile) -and $single.Problems.Count -eq 0)
    Assert-True 'но и каталог консоли не закрыт — это предупреждение, а не тишина' ($single.Warnings.Count -eq 1 -and $single.Warnings[0] -match 'каталог консоли')
    $one.agents[0].sandbox = 'workspace-write'
    Write-Config $one
    $soloSandboxed = Get-CodexIsolationPlan (Read-AgentConsoleConfig) 'alpha-cx'
    $soloMap = @{}; foreach ($entry in $soloSandboxed.Profile.filesystem) { $soloMap[[string]$entry[0]] = [string]$entry[1] }
    Assert-Equal 'один проект с песочницей: каталог консоли закрыт и тут (2FA, реестр, секрет панели)' $soloMap[(Get-AgentConsoleHome)] 'none'
    Assert-True 'и это не отказ запуска' ((-not $soloSandboxed.Needed) -and $soloSandboxed.Problems.Count -eq 0)

    Write-Host 'Лаунчер (-DryRun):' -ForegroundColor Cyan
    Write-Config $two
    $launcher = Join-Path $repoRoot 'agents\codex\launch.ps1'
    New-Item -ItemType Directory -Force -Path (Join-Path (Get-AgentConsoleHome) 'agents\alpha-cx') | Out-Null
    [IO.File]::WriteAllText((Join-Path (Get-AgentConsoleHome) 'agents\alpha-cx\prompt.md'), "Ты художник.`n", $utf8)
    $null = $null | & powershell -NoProfile -ExecutionPolicy Bypass -File $launcher -AgentId 'alpha-cx' -DryRun
    Assert-True 'без допущенных в access.json агент не поднимается' ($LASTEXITCODE -ne 0)
    [IO.File]::WriteAllText((Join-Path (Get-CodexAgentStateDir 'alpha-cx') 'access.json'), '{"dmPolicy":"allowlist","allowFrom":["111","222"],"groups":{},"pending":{}}', $utf8)
    $dry = & $launcher -AgentId 'alpha-cx' -DryRun
    Assert-Equal 'рабочая папка — проекта' $dry.Env.CODEX_TELEGRAM_WORKSPACE $workA
    Assert-Equal 'роль — prompt.md реестра' $dry.Env.CODEX_TELEGRAM_ROLE_FILE (Join-Path (Get-AgentConsoleHome) 'agents\alpha-cx\prompt.md')
    Assert-Equal 'модель и ступень — из реестра' "$($dry.Env.CODEX_TELEGRAM_MODEL)|$($dry.Env.CODEX_TELEGRAM_EFFORT)" 'gpt-5.6-terra|medium'
    Assert-Equal 'каталог состояния моста прежнего вида' $dry.Env.CODEX_TELEGRAM_STATE_DIR (Join-Path (Get-CodexAgentStateDir 'alpha-cx') 'state')
    Assert-Equal 'доступ — access.json, первый допущенный — для отчётов' "$($dry.Env.CODEX_TELEGRAM_ACCESS_FILE)|$($dry.Env.TELEGRAM_ALLOWED_USER_ID)" ("{0}|111" -f (Join-Path (Get-CodexAgentStateDir 'alpha-cx') 'access.json'))
    Assert-Equal 'папка данных — в writableRoots' $dry.Env.CODEX_TELEGRAM_WRITABLE_ROOTS (ConvertTo-Json -InputObject @($dataA) -Compress)
    Assert-True 'журнал — launch.log каталога агента' ($dry.Env.CODEX_TELEGRAM_LOG_FILE -eq (Join-Path (Get-CodexAgentStateDir 'alpha-cx') 'launch.log'))
    Assert-True 'мост — из этого репозитория' ($dry.BridgeDir -eq (Join-Path $repoRoot 'codex-bridge'))
    # Группы: адресат и сторож петли — chatRouting реестра в полной форме (ядро, план запуска).
    $routing = $dry.Env.CODEX_TELEGRAM_CHAT_ROUTING | ConvertFrom-Json
    Assert-Equal 'мост получает chatRouting реестра: режим общий, адресат по умолчанию' "$($routing.mode)|$($routing.unaddressed)|$($routing.botLoop.maxConsecutive)" 'shared|all|6'

    # То же окружение собирает лаунчер для Linux и macOS (console-core\launch-codex.mjs).
    $nodeEnv = (& node (Join-Path $repoRoot 'tests\fixtures\codex-launch-dump.mjs') 'alpha-cx') | ConvertFrom-Json
    Assert-Equal 'переменные моста: Node и лаунчер — один набор' ((@($nodeEnv.PSObject.Properties.Name) | Sort-Object) -join ';') ((@($dry.Env.Keys) | Sort-Object) -join ';')
    $envDiffers = @($dry.Env.Keys | Where-Object { (([string]$nodeEnv.$_) -replace "`r", '') -cne (([string]$dry.Env[$_]) -replace "`r", '') })
    Assert-Equal 'переменные моста: Node и лаунчер — одинаковые значения' ($envDiffers -join ';') ''

    # Агент только для групп (личка пуста): поднимается, как агент Claude с тем же access.json, —
    # без TELEGRAM_ALLOWED_USER_ID; Node-лаунчер решает так же.
    $accessPath = Join-Path (Get-CodexAgentStateDir 'alpha-cx') 'access.json'
    $accessBefore = [IO.File]::ReadAllText($accessPath)
    [IO.File]::WriteAllText($accessPath, '{"dmPolicy":"allowlist","allowFrom":[],"groups":{"-100":{"requireMention":true,"allowFrom":["111"]}},"pending":{}}', $utf8)
    $groupsOnly = & $launcher -AgentId 'alpha-cx' -DryRun
    Assert-Equal 'только группы: агент поднимается, лички для отчётов нет' "$($groupsOnly.Env.CODEX_TELEGRAM_ACCESS_FILE)|$($groupsOnly.Env.TELEGRAM_ALLOWED_USER_ID)" ("{0}|" -f $accessPath)
    $nodeGroups = (& node (Join-Path $repoRoot 'tests\fixtures\codex-launch-dump.mjs') 'alpha-cx') | ConvertFrom-Json
    Assert-Equal 'только группы: Node-лаунчер тоже поднимает и без лички' "$($nodeGroups.TELEGRAM_ALLOWED_USER_ID)" ''
    [IO.File]::WriteAllText($accessPath, '{"dmPolicy":"allowlist","allowFrom":[],"groups":{},"pending":{}}', $utf8)
    $null = $null | & powershell -NoProfile -ExecutionPolicy Bypass -File $launcher -AgentId 'alpha-cx' -DryRun
    Assert-True 'ни лички, ни групп — агент не поднимается' ($LASTEXITCODE -ne 0)
    [IO.File]::WriteAllText($accessPath, $accessBefore, $utf8)

    # Профиль, собранный PowerShell, обязан разбираться мостом на Node: проверка
    # через настоящий parsePermissions, а не повтором его правил здесь.
    $probe = Join-Path $root 'parse-profile.mjs'
    $moduleUrl = ([Uri](Join-Path $repoRoot 'codex-bridge\sandbox-profile.mjs')).AbsoluteUri
    [IO.File]::WriteAllText($probe, "import { parsePermissions, deniedPaths } from '$moduleUrl'; const p = parsePermissions(process.env.CODEX_TELEGRAM_PERMISSIONS); process.stdout.write(JSON.stringify({ n: p.filesystem.length, denied: deniedPaths(p).length, net: p.network }));", $utf8)
    $env:CODEX_TELEGRAM_PERMISSIONS = $dry.Env.CODEX_TELEGRAM_PERMISSIONS
    $parsed = (& node $probe) | ConvertFrom-Json
    Remove-Item Env:CODEX_TELEGRAM_PERMISSIONS
    Assert-Equal 'мост принимает профиль лаунчера' "$($parsed.n)|$($parsed.denied)|$($parsed.net)" ("{0}|7|True" -f (4 + 2 * 4 + 7)) # разрешения, служебные папки проекта и данных, запреты (4 + папка Claude и 2 папки разговоров Codex)

    $two.agents[0].sandbox = 'danger-full-access'
    Write-Config $two
    $null = $null | & powershell -NoProfile -ExecutionPolicy Bypass -File $launcher -AgentId 'alpha-cx' -DryRun
    Assert-True 'изолировать нечем — агент не поднимается' ($LASTEXITCODE -ne 0)
    $logText = [IO.File]::ReadAllText((Join-Path (Get-CodexAgentStateDir 'alpha-cx') 'launch.log'))
    Assert-True 'причина отказа — в launch.log' ($logText -match 'Изоляция проекта невозможна')
    $two.agents[0].allowNoIsolation = $true
    Write-Config $two
    $allowed = & $launcher -AgentId 'alpha-cx' -DryRun
    Assert-True 'осознанный отказ от изоляции — поднимается, без профиля' ($allowed -and -not $allowed.Env.CODEX_TELEGRAM_PERMISSIONS)
    $two.agents[0].sandbox = 'workspace-write'; $two.agents[0].allowNoIsolation = $false
    $two.agents[1].enabled = $false
    $two.agents[0].enabled = $false
    Write-Config $two
    $null = $null | & powershell -NoProfile -ExecutionPolicy Bypass -File $launcher -AgentId 'alpha-cx' -DryRun
    Assert-True 'выключенный агент не запускается' ($LASTEXITCODE -ne 0)
    $null = $null | & powershell -NoProfile -ExecutionPolicy Bypass -File $launcher -AgentId 'alpha-dev' -DryRun
    Assert-True 'агент Claude лаунчером Codex не запускается' ($LASTEXITCODE -ne 0)
    $two.agents[0].enabled = $true; $two.agents[1].enabled = $true
    Write-Config $two

    Write-Host 'Живая сессия по командной строке:' -ForegroundColor Cyan
    $line = 'powershell.exe -NoProfile -File C:\repo\agents\codex\launch.ps1 -AgentId alpha-cx'
    Assert-True 'своя сессия узнаётся' (Test-CodexLauncherCommandLine $line 'alpha-cx')
    Assert-Equal 'префикс id — не своя сессия' (Test-CodexLauncherCommandLine $line 'alpha') $false
    Assert-Equal 'лаунчер Claude — не сессия Codex' (Test-CodexLauncherCommandLine 'powershell -File C:\repo\agents\claude\launch.ps1 -AgentId alpha-cx' 'alpha-cx') $false
    # Мост, поднятый лаунчером реестра без замка, находится по командной строке окна.
    $cxDir = Get-CodexAgentStateDir 'alpha-cx'
    $snapshot = @{
        10 = [pscustomobject]@{ ProcessId = 10; ParentProcessId = 1; Name = 'powershell.exe'; CommandLine = 'powershell.exe -File C:\repo\agents\codex\launch.ps1 -AgentId alpha-cx' }
        11 = [pscustomobject]@{ ProcessId = 11; ParentProcessId = 10; Name = 'node.exe'; CommandLine = 'node C:\repo\codex-bridge\bridge.mjs' }
        20 = [pscustomobject]@{ ProcessId = 20; ParentProcessId = 1; Name = 'powershell.exe'; CommandLine = 'powershell.exe -File C:\repo\agents\codex\launch.ps1 -AgentId alpha-cx-2' }
        21 = [pscustomobject]@{ ProcessId = 21; ParentProcessId = 20; Name = 'node.exe'; CommandLine = 'node C:\repo\codex-bridge\bridge.mjs' }
    }
    Assert-Equal 'мост реестра без замка — найден по -AgentId' (Find-CodexBridgeProcess $snapshot $cxDir).ProcessId 11
    $snapshot.Remove(10); $snapshot.Remove(11)
    Assert-Equal 'чужой id с тем же префиксом — не наш мост' (Find-CodexBridgeProcess $snapshot $cxDir) $null

    Write-Host 'Сверка доступа и служебные инструкции в лаунчере:' -ForegroundColor Cyan
    $dryOff = & $launcher -AgentId 'alpha-cx' -DryRun
    Assert-Equal 'без 2FA сверка доступа — «выключена», агент поднимается' $dryOff.Access.State 'off'
    # Каталог консоли песочница закрывает — команда расхода в памятке Codex смотрит
    # в копию моста в своём state\usage, а мост знает, откуда её брать.
    $mirrorCommand = Get-AgentUsageCommand (Join-Path (Get-CodexAgentStateDir 'alpha-cx') 'state\usage')
    Assert-True 'памятка Codex: команда расхода — по копии в своём state\usage' $dryOff.Env.AGENT_CONSOLE_EXTRA_INSTRUCTIONS.Contains($mirrorCommand)
    Assert-True 'и не по каталогу консоли (он закрыт песочницей)' (-not $dryOff.Env.AGENT_CONSOLE_EXTRA_INSTRUCTIONS.Contains((Get-AgentUsageCommand)))
    Assert-Equal 'мост получает путь к снимку расхода' $dryOff.Env.CODEX_TELEGRAM_USAGE_SOURCE (Join-Path (Get-AgentConsoleHome) 'usage.json')
    # Копия, которую сделает мост, читается той самой командой (настоящий usage-report.mjs).
    [IO.File]::WriteAllText((Join-Path (Get-AgentConsoleHome) 'usage.json'), ('{"five_hour":{"used_percentage":41,"resets_at":' + [DateTimeOffset]::UtcNow.AddHours(1).ToUnixTimeSeconds() + '},"captured_at":"' + [DateTime]::UtcNow.ToString('o') + '","agent_id":"x"}'), $utf8)
    $mirrorUrl = ([Uri](Join-Path $repoRoot 'codex-bridge\usage-mirror.mjs')).AbsoluteUri
    & node --input-type=module -e ("import { mirrorUsage } from '$mirrorUrl'; mirrorUsage(process.argv[1], process.argv[2]);") (Join-Path (Get-AgentConsoleHome) 'usage.json') (Join-Path (Get-CodexAgentStateDir 'alpha-cx') 'state')
    $mirrorArgs = @((Join-Path $repoRoot 'console-core\usage-report.mjs'), '--home', (Join-Path (Get-CodexAgentStateDir 'alpha-cx') 'state\usage'), '--json')
    $mirrored = (& node @mirrorArgs) | ConvertFrom-Json
    Assert-Equal 'команда памятки видит расход из копии' $mirrored.five_hour.used_percentage 41
    Assert-True 'мост получает памятку Codex своего агента' ($dryOff.Env.AGENT_CONSOLE_EXTRA_INSTRUCTIONS.Contains('TelegramFileReply') -and $dryOff.Env.AGENT_CONSOLE_EXTRA_INSTRUCTIONS.Contains('`alpha-cx`') -and -not $dryOff.Env.AGENT_CONSOLE_EXTRA_INSTRUCTIONS.Contains(' add --every'))
    Assert-Equal 'без 2FA список доступа перечитывается (не static)' $dryOff.Env.CODEX_TELEGRAM_ACCESS_STATIC ''
    # Включаем 2FA на временном каталоге консоли настоящим кодом.
    $enroll = Join-Path $root 'enroll.mjs'
    $guardUrl = ([Uri](Join-Path $repoRoot 'console-core\guard.mjs')).AbsoluteUri
    $totpUrl = ([Uri](Join-Path $repoRoot 'console-core\totp.mjs')).AbsoluteUri
    [IO.File]::WriteAllText($enroll, "import { beginEnrollment, confirmEnrollment } from '$guardUrl'; import { base32Decode, totp } from '$totpUrl'; const now = Date.now(); const { secret } = beginEnrollment(process.env, { now }); confirmEnrollment(process.env, totp(base32Decode(secret), now / 1000), now);", $utf8)
    & node $enroll
    $null = $null | & powershell -NoProfile -ExecutionPolicy Bypass -File $launcher -AgentId 'alpha-cx' -DryRun
    Assert-True 'при 2FA неодобренный список агента Codex — лаунчер его не поднимает' ($LASTEXITCODE -ne 0)
    $refusal = [IO.File]::ReadAllText((Join-Path (Get-CodexAgentStateDir 'alpha-cx') 'launch.log'))
    Assert-True 'причина — доступ не одобрен (вид codex-registry)' ($refusal -match 'не одобрен' -and $refusal -match 'codex-registry:alpha-cx')
    Remove-Item -LiteralPath (Join-Path (Get-AgentConsoleHome) 'security') -Recurse -Force

    Write-Host 'Супервизор: агента без изоляции не поднимает:' -ForegroundColor Cyan
    # Настоящая функция супервизора разбором; вкладки не открываются —
    # Start-AgentTabs только записывает, что открыл бы.
    $errors = $null
    $panelAst = Get-SupervisorAst (Split-Path $PSScriptRoot -Parent) ([ref]$errors)
    foreach ($fnName in @('Start-AgentFromRow', 'Wait-AgentLockFree', 'Get-AgentLockState', 'Clear-SupervisorProblem')) {
        $fn = $panelAst.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fnName }, $true)
        . ([scriptblock]::Create($fn.Extent.Text))
    }
    $script:lockHeldSince = @{}; $script:supervisorProblems = @{}
    $script:opened = @()
    function Start-AgentTabs([object[]]$Tabs) { $script:opened += @($Tabs) }
    $script:launchRequestedAt = @{}
    $rowBase = @{ Бот = 'alpha-cx'; Title = 't'; Launcher = $launcher; Arguments = @('-AgentId', 'alpha-cx'); Dir = (Join-Path $root 'free-dir'); Disabled = $false; StateCode = 'isolation-blocked' }
    $refused = $false
    try { Start-AgentFromRow ([pscustomobject]($rowBase + @{ IsolationProblem = 'песочница danger-full-access' })) } catch { $refused = $_.Exception.Message -match 'изоляция проекта невозможна' }
    Assert-True 'строка «НЕТ ИЗОЛЯЦИИ» — отказ с причиной, вкладка не открыта' ($refused -and $script:opened.Count -eq 0)
    $freeRow = $rowBase.Clone(); $freeRow.StateCode = 'closed'; $freeRow.IsolationProblem = ''
    Start-AgentFromRow ([pscustomobject]$freeRow)
    Assert-Equal 'негатив-контроль: без проблемы изоляции — вкладка открывается' $script:opened.Count 1

    Write-Host 'Супервизор видит новых, включённых и выключенных агентов Codex сразу:' -ForegroundColor Cyan
    # Настоящие функции супервизора разбором; реестр меняется так же, как его
    # меняет веб-панель, — перезаписью config.json.
    foreach ($fnName in @('Get-ClaudeBotsFromConfig', 'Get-CodexBotsFromConfig', 'Update-BotsFromRegistry', 'Get-RegistryStamp', 'Write-SupervisorProblem', 'Clear-SupervisorProblem')) {
        $fn = $panelAst.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fnName }, $true)
        . ([scriptblock]::Create($fn.Extent.Text))
    }
    $script:supervisorProblems = @{}
    $codexRoot = $env:AGENT_CONSOLE_CODEX_CHANNELS
    $codexLauncher = Join-Path $repoRoot 'agents\codex\launch.ps1'
    $codexLegacyLauncher = Join-Path $repoRoot 'agents\codex\launch-telegram-agent.ps1'
    $live = [ordered]@{ projects = @([ordered]@{ id = 'alpha'; workDir = $workA }); agents = @([ordered]@{ id = 'alpha-dev'; project = 'alpha' }) }
    Write-Config $live
    $script:registryStamp = [IO.File]::GetLastWriteTimeUtc((Get-AgentConsoleConfigPath))
    $script:codexBots = @(Get-CodexBotsFromConfig (Read-AgentConsoleConfig))
    Assert-Equal 'вначале агентов Codex нет' @($script:codexBots | Where-Object { $_.Registry }).Count 0
    $live.agents += [ordered]@{ id = 'late-cx'; engine = 'codex'; project = 'alpha' }
    Write-Config $live
    [IO.File]::SetLastWriteTimeUtc((Get-AgentConsoleConfigPath), $script:registryStamp.AddSeconds(5))
    Update-BotsFromRegistry
    $late = @($script:codexBots | Where-Object { $_.Name -eq 'late-cx' })
    Assert-True 'новый агент Codex появился без перезапуска супервизора' ($late.Count -eq 1 -and $late[0].Enabled -and $late[0].Launcher -eq $codexLauncher)
    $live.agents[1].enabled = $false
    Write-Config $live
    [IO.File]::SetLastWriteTimeUtc((Get-AgentConsoleConfigPath), $script:registryStamp.AddSeconds(5))
    Update-BotsFromRegistry
    Assert-Equal 'выключение подхвачено сразу' @($script:codexBots | Where-Object { $_.Name -eq 'late-cx' })[0].Enabled $false
    $live.agents = @($live.agents[0])
    Write-Config $live
    [IO.File]::SetLastWriteTimeUtc((Get-AgentConsoleConfigPath), $script:registryStamp.AddSeconds(5))
    Update-BotsFromRegistry
    Assert-Equal 'убранный из реестра агент Codex исчез' @($script:codexBots | Where-Object { $_.Name -eq 'late-cx' }).Count 0
    Write-Config $two

    Write-Host 'Панель (-Once):' -ForegroundColor Cyan
    # Агент старой схемы, ещё не перенесённый, и перенесённый со старым agent.json.
    $legacyDir = Join-Path $env:AGENT_CONSOLE_CODEX_CHANNELS 'legacy-cx'
    New-Item -ItemType Directory -Force -Path $legacyDir | Out-Null
    [IO.File]::WriteAllText((Join-Path $legacyDir 'agent.json'), (ConvertTo-Json @{ name = 'legacy-cx'; workspace = $workB; model = 'gpt-5.5' }), $utf8)
    $panelOut = ($null | & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $repoRoot 'panel\launch-all.ps1') -Once 2>&1 | Out-String)
    Assert-True 'панель видит агентов Codex реестра' ($panelOut -match 'alpha-cx' -and $panelOut -match 'beta-cx')
    Assert-True 'панель видит неперенесённого агента старой схемы' ($panelOut -match 'legacy-cx')
    Assert-Equal 'перенесённый агент — одна строка таблицы, а не две' @($panelOut -split "`r?`n" | Where-Object { $_ -match '^\s*Codex\b.*\bbeta-cx\b' }).Count 1
    Assert-True 'счётчик агентов Codex' ($panelOut -match 'Codex 3')
}
finally {
    foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
    if (-not (Remove-TestTempDir $root)) { $script:failed++ }
}

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed) -ForegroundColor $(if ($failed) { 'Red' } else { 'Green' })
if ($failed) { exit 1 }
