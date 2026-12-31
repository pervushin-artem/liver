# Консоли агентов внутри Liver — сторона супервизора (panel\launch-all.ps1):
# режим из settings.json, вид агента по лаунчеру вкладки, каталог держателя совпадает с
# console-core\agent-launchers.mjs, исходы запуска держателя и узнавание сессии «в Liver».
# Держатель подменён скриптами node: агенты не запускаются.

. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path $PSScriptRoot -Parent
. (Join-Path $repoRoot 'panel\agent-config.ps1')
Set-PanelLanguageOverride 'ru'

$failed = 0
$passed = 0
function Assert-Equal([string]$Name, $Actual, $Expected) {
    if ("$Actual" -ceq "$Expected") { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}: ждали '{1}', получили '{2}'" -f $Name, $Expected, $Actual) -ForegroundColor Red }
}

$root = New-TestTempDir 'ac-holder'
$savedHome = $env:AGENT_CONSOLE_HOME
$env:AGENT_CONSOLE_HOME = Join-Path $root 'home'
New-Item -ItemType Directory -Force -Path $env:AGENT_CONSOLE_HOME | Out-Null

try {
    $errors = $null
    $ast = Get-SupervisorAst (Split-Path $PSScriptRoot -Parent) ([ref]$errors)
    foreach ($fnName in @('Get-ConsolesMode', 'Get-ConsoleHolderTarget', 'Get-ConsoleHolderDir', 'Get-TabLauncherArguments', 'Test-TabNeedsWindow', 'Start-AgentWindow', 'ConvertTo-TerminalArgument', 'Test-ConsoleHolderCommandLine', 'Start-ConsoleHolder', 'Start-ScrubbedProcess', 'ConvertTo-CommandLineArgument')) {
        $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fnName }, $true)
        if (-not $fn) { throw "нет функции $fnName" }
        . ([scriptblock]::Create($fn.Extent.Text))
    }
    $claudeLauncher = Join-Path $repoRoot 'agents\claude\launch.ps1'
    $codexLauncher = Join-Path $repoRoot 'agents\codex\launch.ps1'
    $codexLegacyLauncher = Join-Path $repoRoot 'agents\codex\launch-telegram-agent.ps1'
    $realHostStart = Join-Path $repoRoot 'console-host\start.mjs'
    $consoleHostStart = $realHostStart

    Write-Host 'Режим консолей:' -ForegroundColor Cyan
    $settings = Join-Path $env:AGENT_CONSOLE_HOME 'settings.json'
    Assert-Equal 'без settings.json — вкладки Windows Terminal' (Get-ConsolesMode) 'terminal'
    Set-Content -LiteralPath $settings -Value '{"language":"ru","consoles":"liver"}' -Encoding UTF8
    Assert-Equal 'consoles=liver — внутри Liver' (Get-ConsolesMode) 'liver'
    Set-Content -LiteralPath $settings -Value '{"consoles":"что-то"}' -Encoding UTF8
    Assert-Equal 'незнакомое значение — вкладки' (Get-ConsolesMode) 'terminal'
    Set-Content -LiteralPath $settings -Value '{' -Encoding UTF8
    Assert-Equal 'битый файл — вкладки' (Get-ConsolesMode) 'terminal'

    Write-Host 'Вид агента по вкладке:' -ForegroundColor Cyan
    $tab = { param($launcher, $arguments) [pscustomobject]@{ Title = 'Агент'; Launcher = $launcher; LauncherArguments = @($arguments) } }
    $t = Get-ConsoleHolderTarget (& $tab $claudeLauncher @('-AgentId', 'dev-1'))
    Assert-Equal 'Claude' "$($t.Kind)|$($t.Agent)" 'claude|dev-1'
    $t = Get-ConsoleHolderTarget (& $tab $codexLauncher @('-AgentId', 'cx'))
    Assert-Equal 'Codex' "$($t.Kind)|$($t.Agent)" 'codex|cx'
    $t = Get-ConsoleHolderTarget (& $tab $codexLegacyLauncher @('-AgentDir', $root))
    Assert-Equal 'Codex старой схемы' "$($t.Kind)|$($t.Agent)" "codex-legacy|$root"
    Assert-Equal 'чужой лаунчер — не в держатель' ($null -eq (Get-ConsoleHolderTarget (& $tab 'C:\x.ps1' @('-AgentId', 'a')))) $true
    Assert-Equal 'не те аргументы — не в держатель' ($null -eq (Get-ConsoleHolderTarget (& $tab $claudeLauncher @('-AgentDir', 'a')))) $true

    Write-Host 'Каталог держателя — тот же, что у держателя (console-core\agent-launchers.mjs):' -ForegroundColor Cyan
    $launchersUrl = ([Uri](Join-Path $repoRoot 'console-core\agent-launchers.mjs')).AbsoluteUri
    $nodeDirs = & node --input-type=module -e "const m = await import('$launchersUrl'); console.log(m.holderDir('claude','dev-1')); console.log(m.holderDir('codex-legacy', process.argv[1]));" $root
    Assert-Equal 'Claude' (Get-ConsoleHolderDir 'claude' 'dev-1') $nodeDirs[0]
    Assert-Equal 'Codex старой схемы (хэш каталога)' (Get-ConsoleHolderDir 'codex-legacy' $root) $nodeDirs[1]

    Write-Host 'Исходы запуска держателя:' -ForegroundColor Cyan
    $claudeTab = & $tab $claudeLauncher @('-AgentId', 'dev-1')
    $status = Join-Path (Get-ConsoleHolderDir 'claude' 'dev-1') 'holder.json'
    $fake = { param($body) $file = Join-Path $root ('fake-' + [guid]::NewGuid().ToString('N') + '.mjs'); [IO.File]::WriteAllText($file, $body); $file }
    $consoleHostStart = & $fake 'process.exit(3);'
    Assert-Equal 'нет библиотек (3) — точно не запущен' (Start-ConsoleHolder $claudeTab) 'failed'
    $consoleHostStart = & $fake 'process.exit(2);'
    Assert-Equal 'неверные аргументы (2) — тоже' (Start-ConsoleHolder $claudeTab) 'failed'
    $consoleHostStart = & $fake 'process.exit(5);'
    Assert-Equal 'не открылась псевдоконсоль (5) — тоже' (Start-ConsoleHolder $claudeTab) 'failed'
    $consoleHostStart = & $fake 'process.exit(4);'
    Assert-Equal 'держатель уже работает (4) — вкладку не открывать' (Start-ConsoleHolder $claudeTab) 'started'
    $writer = "import { mkdirSync, writeFileSync } from 'node:fs'; import { dirname } from 'node:path'; const f = process.env.FAKE_STATUS; mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, JSON.stringify({ pid: process.pid })); setTimeout(() => {}, 3000);"
    $env:FAKE_STATUS = $status
    $consoleHostStart = & $fake $writer
    Assert-Equal 'файл состояния появился — запущен' (Start-ConsoleHolder $claudeTab) 'started'
    Set-Content -LiteralPath $status -Value '{"pid":4}' -Encoding UTF8
    $consoleHostStart = & $fake 'process.exit(3);'
    Assert-Equal 'файл от прежнего держателя — не «запущен»: нет библиотек (3) видно' (Start-ConsoleHolder $claudeTab) 'failed'
    Remove-Item -LiteralPath $status -Force
    $consoleHostStart = & $fake 'setTimeout(() => {}, 5000);'
    Assert-Equal 'молчит — «не знаю», вкладку НЕ открывать (иначе ДУБЛЬ)' (Start-ConsoleHolder $claudeTab 2) 'unknown'
    $consoleHostStart = & $fake 'process.exit(0);'
    Assert-Equal 'агент запускался и вышел сам (0) — вкладка его не спасёт' (Start-ConsoleHolder $claudeTab) 'started'
    $consoleHostStart = & $fake "import './нет-такого.mjs';"
    Assert-Equal 'держатель упал до запуска агента (ошибка загрузки) — не запущен' (Start-ConsoleHolder $claudeTab) 'failed'
    $consoleHostStart = $realHostStart
    Assert-Equal 'чужая вкладка — не в держатель' (Start-ConsoleHolder (& $tab 'C:\x.ps1' @('-AgentId', 'a'))) 'failed'

    Write-Host 'Держатель не поднялся — окно на экране владельца само не открывается:' -ForegroundColor Cyan
    # Настоящий Start-AgentTabs; запуски окон подменены записью, держатель — «точно не запущен».
    $tabsFn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Start-AgentTabs' }, $true)
    $windowsOpened = & {
        $opened = New-Object Collections.Generic.List[string]
        . ([scriptblock]::Create($tabsFn.Extent.Text))
        function Clear-ChannelPluginAuthVeto { [pscustomobject]@{ Status = 'none' } }
        function Start-ConsoleHolder($Tab) { 'failed' }
        function Start-ScrubbedProcess { $opened.Add('process'); $null }
        function Start-ScrubbedConsoleProcess { $opened.Add('console') }
        $counts = @()
        foreach ($mode in @('liver', 'terminal')) {
            $opened.Clear()
            Set-Content -LiteralPath $settings -Value ('{"consoles":"' + $mode + '"}') -Encoding UTF8
            Start-AgentTabs @($claudeTab) 6>$null | Out-Null
            $counts += $opened.Count
        }
        , $counts
    }
    Assert-Equal 'режим «В окне Liver»: ни вкладки, ни окна' $windowsOpened[0] 0
    Assert-Equal 'негатив-контроль: режим вкладок открывает окно' ($windowsOpened[1] -gt 0) $true

    Write-Host 'Аргументы с пробелом и косой чертой в конце доходят как есть:' -ForegroundColor Cyan
    $values = @('C:\x y\', 'a"b', 'C:\p q\\"r', 'простой')
    $line = (@($values | ForEach-Object { ConvertTo-CommandLineArgument $_ }) -join ' ')
    $echo = Join-Path $root 'echo-args.js'
    [IO.File]::WriteAllText($echo, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = (Get-Command node.exe).Source
    $info.Arguments = ('"{0}" {1}' -f $echo, $line)
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8
    $p = [Diagnostics.Process]::Start($info)
    $got = $p.StandardOutput.ReadToEnd() | ConvertFrom-Json
    $p.WaitForExit()
    Assert-Equal 'разбор Windows вернул те же аргументы' (($got | ConvertTo-Json -Compress)) (($values | ConvertTo-Json -Compress))
    Assert-Equal 'каталог с косой чертой в конце — тот же держатель' (Get-ConsoleHolderDir 'codex-legacy' ($root + '\')) (Get-ConsoleHolderDir 'codex-legacy' $root)

    Write-Host 'Лаунчер в консоли Liver не ждёт Enter, которого некому нажать:' -ForegroundColor Cyan
    . (Join-Path $repoRoot 'panel\agent-instance.ps1')
    $script:slept = 0
    function Start-Sleep([int]$Seconds) { $script:slept = $Seconds }
    $savedHosted = $env:AGENT_CONSOLE_HOSTED
    try {
        $env:AGENT_CONSOLE_HOSTED = '1'
        $watch = [Diagnostics.Stopwatch]::StartNew()
        Wait-LauncherExit
        Assert-Equal 'в консоли Liver — пауза и выход, без чтения ввода' "$($script:slept)|$($watch.Elapsed.TotalSeconds -lt 5)" '8|True'
    }
    finally { $env:AGENT_CONSOLE_HOSTED = $savedHosted; Remove-Item Function:\Start-Sleep }
    # Ни один лаунчер не ждёт Enter сам: только через Wait-LauncherExit.
    $direct = @(Get-ChildItem (Join-Path $repoRoot 'agents') -Recurse -Filter *.ps1 | Select-String -Pattern "\[Console\]::ReadLine\(\)|Read-Host\s+'Enter|Read-Host\s+`"Enter" | ForEach-Object { '{0}:{1}' -f $_.Path, $_.LineNumber })
    Assert-Equal 'лаунчеры не ждут Enter напрямую' ($direct -join '; ') ''
    $codex = Get-Content -LiteralPath (Join-Path $repoRoot 'agents\codex\launch.ps1') -Raw -Encoding UTF8
    Assert-Equal 'Codex: пауза после падения моста — после снятия замка' ($codex.IndexOf('Exit-AgentInstanceLock $instanceLock') -lt $codex.LastIndexOf('Wait-LauncherExit')) $true

    Write-Host 'Сессия в Liver узнаётся по командной строке держателя:' -ForegroundColor Cyan
    Assert-Equal 'node console-host\start.mjs' (Test-ConsoleHolderCommandLine ('"C:\Program Files\nodejs\node.exe" "{0}" --kind claude --agent a' -f $realHostStart.ToUpperInvariant())) $true
    Assert-Equal 'держатель на Electron' (Test-ConsoleHolderCommandLine ('"C:\Programs\Liver.exe" "{0}" --kind claude --agent a' -f $realHostStart)) $true
    Assert-Equal 'путь держателя в тексте роли — нет' (Test-ConsoleHolderCommandLine ('"C:\u\claude.exe" --append-system-prompt "правишь {0} и другое"' -f $realHostStart)) $false
    Assert-Equal 'другой node — нет' (Test-ConsoleHolderCommandLine '"node.exe" C:\other\start.mjs') $false
}
finally {
    $env:AGENT_CONSOLE_HOME = $savedHome
    Start-Sleep -Milliseconds 300
    if (-not (Remove-TestTempDir $root)) { $script:failed++ }
}

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed) -ForegroundColor $(if ($failed) { 'Red' } else { 'Green' })
if ($failed) { exit 1 }
