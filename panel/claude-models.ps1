# Модели Claude для PowerShell-стороны.
#
# Одна таблица — console-core\claude-models.json; её же читают ядро на Node
# (console-core\claude-models.mjs) и страница (каталог приходит через API). models — для
# выбора, по порядку показа; legacy — прошлые модели: агент на такой работает дальше и
# подписан ею, но новым выбором она не предлагается. Модель агента панель сама не меняет —
# перевести агента на новую модель решает владелец. Модель нового агента — defaultModel
# движка в console-core\engines.json. Равенство с Node держит tests/test-claude-models.mjs.

# Таблица движков — всегда своя копия в области того, кто подключил этот файл: $script: в
# функциях engines.ps1 — область вызывающего скрипта. Лаунчер (agent-runtime.ps1, запущен
# через &) видит функции engines.ps1 от launch.ps1, но не его $script:engineTable.
. (Join-Path $PSScriptRoot 'engines.ps1')

$script:claudeModelTableFile = Join-Path (Split-Path $PSScriptRoot -Parent) 'console-core\claude-models.json'
$script:claudeModelTable = $null
$script:claudeModelLabels = $null

function Get-ClaudeModelTable {
    if (-not $script:claudeModelTable) {
        $script:claudeModelTable = [IO.File]::ReadAllText($script:claudeModelTableFile, [Text.Encoding]::UTF8) | ConvertFrom-Json
    }
    return $script:claudeModelTable
}

# Модели для выбора по порядку таблицы: объекты с полями id и label.
function Get-ClaudeModelChoices { return @((Get-ClaudeModelTable).models) }

# id -> подпись, нынешние и прошлые модели. Подпись нужна на каждом проходе статуса по два
# раза на агента. Конвейер Where-Object | Select-Object в долгоживущем супервизоре дорожал со
# временем и к суткам работы съедал больше половины прохода (замер 10.12.2026) — поэтому
# словарь, собранный один раз. Ключи сравниваются точно, как в Node.
function Get-ClaudeModelLabelMap {
    if (-not $script:claudeModelLabels) {
        $table = Get-ClaudeModelTable
        $map = New-Object System.Collections.Hashtable ([StringComparer]::Ordinal)
        foreach ($entry in @($table.models) + @($table.legacy)) { $map[[string]$entry.id] = [string]$entry.label }
        $script:claudeModelLabels = $map
    }
    return $script:claudeModelLabels
}

# Знает ли панель модель — нынешнюю или прошлую.
function Test-ClaudeModelKnown([string]$Model) {
    return (Get-ClaudeModelLabelMap).ContainsKey([string]$Model)
}

# Подпись модели для людей («Opus 5.6»); неизвестная — сам id.
function Get-ClaudeModelLabel([string]$Model) {
    $label = (Get-ClaudeModelLabelMap)[[string]$Model]
    if ($label) { return $label }
    return $Model
}

# Модель нового агента и запасная, когда ни реестр, ни model.txt не назвали знакомую.
function Get-ClaudeDefaultModel { return [string](Get-EngineInfo 'claude').defaultModel }

# Выбор модели в консольном пульте: «[1] Fable 5.2 | [2] Opus 5.6 | …» по порядку таблицы.
function Get-ClaudeModelChoicesText {
    $choices = Get-ClaudeModelChoices
    $parts = for ($i = 0; $i -lt $choices.Count; $i++) { '[{0}] {1}' -f ($i + 1), [string]$choices[$i].label }
    return ($parts -join ' | ')
}

# Модель по клавише цифры (D1 или NumPad1 — первая модель таблицы); другая клавиша — $null.
function Get-ClaudeModelByKey([string]$Key) {
    if ($Key -notmatch '^(D|NumPad)([1-9])$') { return $null }
    $choices = Get-ClaudeModelChoices
    $index = [int]$Matches[2] - 1
    if ($index -ge $choices.Count) { return $null }
    return [string]$choices[$index].id
}
