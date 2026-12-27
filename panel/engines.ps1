# Таблица возможностей движков для PowerShell-стороны.
#
# Один источник — console-core\engines.json; его же читает ядро на Node
# (console-core\engines.mjs). Решение «у этого движка так» берётся из таблицы, а не
# сравнением с 'codex': третий движок при таком сравнении молча стал бы Claude.
# Неизвестный движок — исключение, пустой — движок по умолчанию (агенты первых версий).
# Равенство ответов этого файла и engines.mjs держит tests/test-engines.mjs.

$script:engineTableFile = Join-Path (Split-Path $PSScriptRoot -Parent) 'console-core\engines.json'
$script:engineTable = $null

function Get-EngineTable {
    if (-not $script:engineTable) {
        $script:engineTable = [IO.File]::ReadAllText($script:engineTableFile, [Text.Encoding]::UTF8) | ConvertFrom-Json
    }
    return $script:engineTable
}

# Id движков по порядку таблицы.
function Get-EngineIds { return @((Get-EngineTable).engines | ForEach-Object { [string]$_.id }) }

# Знает ли таблица движок (пустой — движок по умолчанию).
function Test-EngineKnown([string]$Id) {
    if (-not $Id) { return $true }
    return (@(Get-EngineIds) -ccontains $Id)
}

# Возможности движка; неизвестный — исключение с понятным текстом.
function Get-EngineInfo([string]$Id) {
    $table = Get-EngineTable
    $key = $(if ($Id) { $Id } else { [string]$table.default })
    $entry = @($table.engines | Where-Object { [string]$_.id -ceq $key })[0]
    if (-not $entry) { throw (Get-PanelText 'registry.agent.engine_unsupported' @{ engine = $key }) }
    return $entry
}

# Как назвать движок оператору: модель этой машины — словом панели (ps.provider.local),
# остальные — подписью таблицы (Claude, Codex, DeepSeek — имена, а не слова).
function Get-EngineDisplayLabel($Engine) {
    if (-not $Engine) { return '' }
    if ([string]$Engine.modelSource -eq 'installed') { return (Get-PanelText 'ps.provider.local') }
    return [string]$Engine.label
}

# Роутер чатов и чаты «сессии на чат» — в каталоге состояния движка (runtimeSubdir): у Claude —
# прямо в каталоге агента, у движков под мостом Codex — в его state. Зеркало routerStatusPath и
# chatsDirOf из console-core\engines.mjs: пути одни и те же у панели, службы и веба.
function Get-EngineRouterStatusPath([string]$Dir, $Engine) {
    $root = $(if ($Engine -and [string]$Engine.runtimeSubdir) { Join-Path $Dir ([string]$Engine.runtimeSubdir) } else { $Dir })
    return (Join-Path (Join-Path $root 'router') 'status.json')
}

function Get-EngineChatsDir([string]$Dir, $Engine) {
    $root = $(if ($Engine -and [string]$Engine.runtimeSubdir) { Join-Path $Dir ([string]$Engine.runtimeSubdir) } else { $Dir })
    return (Join-Path $root 'chats')
}

# Движок строки таблицы супервизора: по Kind (id движка) или по подписи «Провайдер»
# (подпись движка в таблице — label). Секретарь и прочее — $null.
function Get-RowEngine($Row) {
    if (-not $Row) { return $null }
    $table = Get-EngineTable
    $kind = [string]$Row.Kind
    if ($kind) { return @($table.engines | Where-Object { [string]$_.id -ceq $kind })[0] }
    $label = [string]$Row.Провайдер
    if ($label) { return @($table.engines | Where-Object { [string]$_.label -ceq $label })[0] }
    return $null
}
