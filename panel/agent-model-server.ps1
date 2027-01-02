# Сервер моделей со стороны консольной панели Windows: супервизор только следит, что
# демон жив (раз в 30 с), — сам демон, его настройка и проверка движка живут в
# console-core\model-server (Node), одна реализация на три системы.
#
# Выключено по умолчанию: пока нет файла настройки <каталог консоли>\model-server\config.json,
# супервизор даже не зовёт node — для тех, кто локальными моделями не пользуется, ничего
# не меняется. Включено ли на самом деле ("enabled": true), решает уже cli.mjs ensure.

$script:modelServerCli = Join-Path (Split-Path $PSScriptRoot -Parent) 'console-core\model-server\cli.mjs'

function Get-ModelServerConfigPath { return (Join-Path (Get-AgentConsoleHome) 'model-server\config.json') }

# Включена ли модель агента на этом движке (для строки уведомлений при «Запустить»): решает ядро,
# agentModelOn в console-core\model-server\index.mjs (команда model-on) — то же, что спрашивает
# служба Linux и macOS. Движок без сервера моделей — $true без вызова node. Ядро не ответило —
# $false: лишнее предупреждение лучше молча запущенного агента, который ответит «работать не могу».
function Test-AgentModelOn($Engine, [string]$AgentId) {
    if (-not $Engine -or $Engine.modelServer -ne $true) { return $true }
    return ((@(Invoke-NodeLines @($script:modelServerCli, 'model-on', [string]$Engine.id, $AgentId)) -join '') -eq 'true')
}

# disabled | paused | running | started | replacing; сбой запуска node — исключение с текстом ядра.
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
    $result = Invoke-NodeJson @($script:modelServerCli, 'ensure')
    if ($null -eq $result) { throw 'node: model server CLI gave no answer' }
    if ($result.error) { throw [string]$result.error }
    return [string]$result.result
}
