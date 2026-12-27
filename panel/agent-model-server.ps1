# Сервер моделей со стороны консольной панели Windows: супервизор только следит, что
# демон жив (раз в 30 с), — сам демон, его настройка и проверка движка живут в
# console-core\model-server (Node), одна реализация на три системы.
#
# Выключено по умолчанию: пока нет файла настройки <каталог консоли>\model-server\config.json,
# супервизор даже не зовёт node — для тех, кто локальными моделями не пользуется, ничего
# не меняется. Включено ли на самом деле ("enabled": true), решает уже cli.mjs ensure.

$script:modelServerCli = Join-Path (Split-Path $PSScriptRoot -Parent) 'console-core\model-server\cli.mjs'

function Get-ModelServerConfigPath { return (Join-Path (Get-AgentConsoleHome) 'model-server\config.json') }

# Включена ли модель агента на этом движке (для строки уведомлений консольной панели):
# модель этой машины — сервер моделей включён; DeepSeek — включён и есть согласие на этого
# агента. Остальные движки — $true. Ключ согласия и версию текста проверяет сам демон; здесь —
# только чтобы не запускать молча агента, который ответит «работать не могу».
function Test-AgentModelOn($Engine, [string]$AgentId) {
    if (-not $Engine -or $Engine.modelServer -ne $true) { return $true }
    $configPath = Get-ModelServerConfigPath
    if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) { return $false }
    try { $config = [IO.File]::ReadAllText($configPath, [Text.Encoding]::UTF8) | ConvertFrom-Json } catch { return $false }
    if ([string]$Engine.modelSource -eq 'api') {
        if (-not $config.deepseek -or $config.deepseek.enabled -ne $true -or -not $config.deepseek.consents) { return $false }
        return (@($config.deepseek.consents.PSObject.Properties.Name) -ccontains $AgentId)
    }
    return ($config.enabled -eq $true)
}

# disabled | running | started; сбой запуска node — исключение с текстом ядра.
function Invoke-ModelServerEnsure {
    $configPath = Get-ModelServerConfigPath
    if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) { return 'disabled' }
    # Ни локальные модели, ни DeepSeek (его шлюз — в том же демоне) не включены — node не
    # нужен: работающий демон, увидев это, уходит сам.
    try {
        $config = [IO.File]::ReadAllText($configPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
        $enabled = ($config.enabled -eq $true) -or ($config.deepseek -and $config.deepseek.enabled -eq $true)
    } catch { $enabled = $false }
    if (-not $enabled) { return 'disabled' }
    $out = Join-Path ([IO.Path]::GetTempPath()) ("panel-models-out-{0}.json" -f [guid]::NewGuid().ToString('N'))
    # Агентская переменная, унаследованная панелью, закрыла бы команду (она не для агента).
    $savedAgent = $env:AGENT_CONSOLE_AGENT_ID
    $savedEngine = $env:AGENT_CONSOLE_ENGINE
    $env:AGENT_CONSOLE_AGENT_ID = $null
    $env:AGENT_CONSOLE_ENGINE = $null
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $null = & node $script:modelServerCli 'ensure' '--json-out' $out 2>$null
        if (-not (Test-Path -LiteralPath $out)) { throw 'node: model server CLI gave no answer' }
        $result = [IO.File]::ReadAllText($out, [Text.Encoding]::UTF8) | ConvertFrom-Json
        if ($result.error) { throw [string]$result.error }
        return [string]$result.result
    }
    finally {
        $env:AGENT_CONSOLE_AGENT_ID = $savedAgent
        $env:AGENT_CONSOLE_ENGINE = $savedEngine
        $ErrorActionPreference = $savedPreference
        Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue
    }
}
