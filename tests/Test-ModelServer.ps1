# Сервер моделей со стороны консольной панели Windows (panel/agent-model-server.ps1):
# без файла настройки супервизор не зовёт node вовсе, с файлом — зовёт cli.mjs ensure и
# получает ответ ядра файлом; связка в launch-all.ps1 на месте. Демон тут не поднимается
# (настройка с "enabled": false) — его проверяет tests/test-model-server.mjs.
# Все пути — во временной папке: живое состояние оператора не трогается.

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path $PSScriptRoot -Parent
. (Join-Path $repoRoot 'panel\agent-config.ps1')
. (Join-Path $repoRoot 'panel\agent-model-server.ps1')

$failed = 0
$passed = 0
function Assert-Equal([string]$Name, $Actual, $Expected) {
    if ("$Actual" -ceq "$Expected") { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}: ждали '{1}', получили '{2}'" -f $Name, $Expected, $Actual) -ForegroundColor Red }
}

$root = Join-Path ([IO.Path]::GetTempPath()) ('ac-models-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $root | Out-Null
$saved = @{}
foreach ($name in @('AGENT_CONSOLE_HOME', 'AGENT_CONSOLE_CLAUDE_CHANNELS', 'AGENT_CONSOLE_CODEX_CHANNELS', 'AGENT_CONSOLE_SECRETARY_HOME', 'AGENT_CONSOLE_AGENT_ID')) { $saved[$name] = [Environment]::GetEnvironmentVariable($name) }
$env:AGENT_CONSOLE_HOME = Join-Path $root 'data\panel'
$env:AGENT_CONSOLE_CLAUDE_CHANNELS = Join-Path $root 'data\agents\claude'
$env:AGENT_CONSOLE_CODEX_CHANNELS = Join-Path $root 'data\agents\codex'
$env:AGENT_CONSOLE_SECRETARY_HOME = Join-Path $root 'data\secretary'

try {
    Write-Host 'Без настройки локальных моделей:' -ForegroundColor Cyan
    $script:nodeCalls = 0
    function node { $script:nodeCalls++ }
    Assert-Equal 'ответ — выключено' (Invoke-ModelServerEnsure) 'disabled'
    Assert-Equal 'node не вызывался' $script:nodeCalls 0
    Remove-Item Function:\node

    Write-Host 'С файлом настройки — решает ядро:' -ForegroundColor Cyan
    $dir = Join-Path $env:AGENT_CONSOLE_HOME 'model-server'
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    [IO.File]::WriteAllText((Join-Path $dir 'config.json'), '{"enabled": false, "engine": "b1-cpu", "model": "m.gguf", "template": "qwen35-panel"}', (New-Object Text.UTF8Encoding $false))
    $env:AGENT_CONSOLE_AGENT_ID = 'helper'
    Assert-Equal 'выключено в настройке — ядро отвечает disabled (и агентская переменная не мешает)' (Invoke-ModelServerEnsure) 'disabled'
    Assert-Equal 'агентская переменная восстановлена' $env:AGENT_CONSOLE_AGENT_ID 'helper'
    $env:AGENT_CONSOLE_AGENT_ID = $null

    # Включён только DeepSeek (его шлюз — в том же демоне): node зовётся и без локальной модели.
    [IO.File]::WriteAllText((Join-Path $dir 'config.json'), '{"enabled": false, "deepseek": {"enabled": true, "consentAt": "2026-12-27T00:00:00Z"}}', (New-Object Text.UTF8Encoding $false))
    $script:nodeCalls = 0
    function node { $script:nodeCalls++; [IO.File]::WriteAllText([string]$args[3], '{"result":"started"}', (New-Object Text.UTF8Encoding $false)) }
    Assert-Equal 'включён DeepSeek — ядро зовётся' (Invoke-ModelServerEnsure) 'started'
    Assert-Equal 'node вызван один раз' $script:nodeCalls 1
    Remove-Item Function:\node

    Write-Host 'Модель агента включена? (строка уведомлений при запуске):' -ForegroundColor Cyan
    $local = Get-EngineInfo 'local'; $cloud = Get-EngineInfo 'deepseek'
    Assert-Equal 'Codex — всегда да' (Test-AgentModelOn (Get-EngineInfo 'codex') 'helper') $true
    Assert-Equal 'локальные модели выключены — нет' (Test-AgentModelOn $local 'helper') $false
    Assert-Equal 'DeepSeek включён, согласия на агента нет — нет' (Test-AgentModelOn $cloud 'helper') $false
    [IO.File]::WriteAllText((Join-Path $dir 'config.json'), '{"enabled": true, "deepseek": {"enabled": true, "consents": {"helper": "2026-12-27T00:00:00Z"}}}', (New-Object Text.UTF8Encoding $false))
    Assert-Equal 'локальные включены — да' (Test-AgentModelOn $local 'helper') $true
    Assert-Equal 'DeepSeek с согласием на агента — да' (Test-AgentModelOn $cloud 'helper') $true
    Assert-Equal 'согласие другого агента не годится' (Test-AgentModelOn $cloud 'other') $false
    [IO.File]::WriteAllText((Join-Path $dir 'config.json'), '{"enabled": false, "deepseek": {"enabled": false, "consents": {"helper": "2026-12-27T00:00:00Z"}}}', (New-Object Text.UTF8Encoding $false))
    Assert-Equal 'DeepSeek выключен — нет, хоть согласие и есть' (Test-AgentModelOn $cloud 'helper') $false
    [IO.File]::WriteAllText((Join-Path $dir 'config.json'), '{ битый', (New-Object Text.UTF8Encoding $false))
    Assert-Equal 'битая настройка — нет' (Test-AgentModelOn $local 'helper') $false

    Write-Host 'Связка в launch-all.ps1:' -ForegroundColor Cyan
    $tokens = $null; $parseErrors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $repoRoot 'panel\launch-all.ps1'), [ref]$tokens, [ref]$parseErrors)
    Assert-Equal 'launch-all.ps1 разбирается без ошибок' @($parseErrors).Count 0
    $calls = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'Invoke-ModelServerEnsure' }, $true))
    Assert-Equal 'супервизор зовёт Invoke-ModelServerEnsure ровно в одном месте' $calls.Count 1
    $guarded = $calls[0].Parent
    while ($guarded -and -not ($guarded -is [System.Management.Automation.Language.IfStatementAst])) { $guarded = $guarded.Parent }
    Assert-Equal 'вызов — под сроком раз в 30 с' ([bool]($guarded -and $guarded.Extent.Text -match 'modelServerNextEnsure')) $true
}
finally {
    foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed) -ForegroundColor $(if ($failed) { 'Red' } else { 'Green' })
if ($failed) { exit 1 }
