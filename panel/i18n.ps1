# Переводы для PowerShell-стороны панели (docs/ПЕРЕВОДЫ.md): тот же словарь
# locales/<язык>/*.json и те же правила, что у console-core/i18n.mjs и
# web-panel/public/i18n.js — плоские ключи, подстановки {name}, формы числа по count.
#
# Язык панели — один на машину: <AGENT_CONSOLE_HOME>\settings.json, поле language.
# Пока его нет — английский (как у веб-панели до выбора). Фразы нет в выбранном
# языке — берётся английская, нет и там — виден сам ключ.
#
# Переводится только то, что видит оператор: строка уведомлений (она же notice в
# runtime\status.json), таблица консоли, экран таймеров. Журналы (launch.log,
# supervisor.log) и текст для агентов остаются по-русски.
#
# Файл подключается из нескольких скриптов панели — повторное подключение безвредно.

$script:panelI18nRoot = Split-Path $PSScriptRoot -Parent
if ($null -eq $script:panelI18nCache) { $script:panelI18nCache = @{} }
if ($null -eq $script:panelLanguageCache) { $script:panelLanguageCache = $null }
if ($null -eq $script:panelLanguageOverride) { $script:panelLanguageOverride = $null }

$script:panelFallbackLanguage = 'en'

function Get-PanelLocalesDir { return (Join-Path $script:panelI18nRoot 'locales') }

# Данные рядом с программой: <Liver>\app → <Liver>\data с меткой установщика. Только в
# настоящем профиле — как ownDataRoot в console-core\paths.mjs: проверка с подставным
# профилем до живых данных не доходит.
function Get-OwnLiverDataRoot {
    if ($env:USERPROFILE -ne [Environment]::GetFolderPath('UserProfile')) { return $null }
    $dir = Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'data'
    if (Test-Path -LiteralPath (Join-Path $dir 'liver-data.json') -PathType Leaf) { return $dir }
    return $null
}

function Get-PanelI18nHome {
    if (Get-Command Get-AgentConsoleHome -CommandType Function -ErrorAction SilentlyContinue) { return (Get-AgentConsoleHome) }
    if ($env:AGENT_CONSOLE_HOME) { return [IO.Path]::GetFullPath($env:AGENT_CONSOLE_HOME) }
    # Без agent-config.ps1 — то же правило папки Liver (console-core\paths.mjs).
    $own = Get-OwnLiverDataRoot
    if ($own) { return (Join-Path $own 'panel') }
    $liver = Join-Path $env:USERPROFILE 'Desktop\Liver\data'
    $legacy = Join-Path $env:USERPROFILE '.agent-console'
    if ((Test-Path -LiteralPath (Join-Path $liver 'liver-data.json') -PathType Leaf) -or -not (Test-Path -LiteralPath $legacy)) { return (Join-Path $liver 'panel') }
    return $legacy
}

function Test-PanelLanguageId([string]$Lang) {
    if ($Lang -notmatch '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$') { return $false }
    return [IO.Directory]::Exists((Join-Path (Get-PanelLocalesDir) $Lang))
}

# Закрепить язык на время сеанса (проверки; $null — снова читать settings.json).
function Set-PanelLanguageOverride([string]$Lang) {
    $script:panelLanguageOverride = $(if ($Lang) { $Lang } else { $null })
}

# Язык панели. settings.json перечитывается только когда он изменился (отметка
# времени записи), поэтому смена языка в веб-панели доходит до супервизора сама.
function Get-PanelLanguage {
    if ($script:panelLanguageOverride) { return $script:panelLanguageOverride }
    $path = Join-Path (Get-PanelI18nHome) 'settings.json'
    try {
        if (-not [IO.File]::Exists($path)) { return $script:panelFallbackLanguage }
        $stamp = [IO.File]::GetLastWriteTimeUtc($path).Ticks
        $cached = $script:panelLanguageCache
        if ($cached -and $cached.Path -eq $path -and $cached.Stamp -eq $stamp) { return $cached.Lang }
        $raw = [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8) | ConvertFrom-Json
        $lang = [string]$raw.language
        if (-not (Test-PanelLanguageId $lang)) { $lang = $script:panelFallbackLanguage }
        $script:panelLanguageCache = @{ Path = $path; Stamp = $stamp; Lang = $lang }
        return $lang
    }
    catch { return $script:panelFallbackLanguage }
}

function Read-PanelI18nJson([string]$Path) {
    return ([IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8) | ConvertFrom-Json)
}

function ConvertTo-PanelMessageValue($Value) {
    if ($Value -is [System.Management.Automation.PSCustomObject]) {
        $forms = @{}
        foreach ($p in $Value.PSObject.Properties) { $forms[$p.Name] = [string]$p.Value }
        return $forms
    }
    return [string]$Value
}

# Все фразы языка одним словарём (все файлы locales/<язык>/*.json). Русскому, как и
# в console-core/i18n.mjs, добавляются подписи состояний и действий из их каталогов.
function Get-PanelMessages([string]$Lang) {
    if ($script:panelI18nCache.ContainsKey($Lang)) { return $script:panelI18nCache[$Lang] }
    $messages = @{}
    if ($Lang -eq 'ru') {
        $core = Join-Path $script:panelI18nRoot 'console-core'
        try {
            foreach ($s in @((Read-PanelI18nJson (Join-Path $core 'agent-states.json')).states)) {
                $messages["state.$($s.code).label"] = [string]$s.label
                $messages["state.$($s.code).hint"] = [string]$s.hint
                if ($s.fix -and $s.fix.label) { $messages["state.$($s.code).fix"] = [string]$s.fix.label }
            }
            foreach ($a in @((Read-PanelI18nJson (Join-Path $core 'panel-actions.json')).actions)) { $messages["action.$($a.id).label"] = [string]$a.label }
        }
        catch { }
    }
    $folder = Join-Path (Get-PanelLocalesDir) $Lang
    if ([IO.Directory]::Exists($folder)) {
        foreach ($file in @([IO.Directory]::GetFiles($folder, '*.json') | Sort-Object)) {
            try { $raw = Read-PanelI18nJson $file } catch { continue }
            foreach ($p in $raw.PSObject.Properties) {
                if ($p.Name.StartsWith('_') -or $messages.ContainsKey($p.Name)) { continue }
                $messages[$p.Name] = ConvertTo-PanelMessageValue $p.Value
            }
        }
    }
    $script:panelI18nCache[$Lang] = $messages
    return $messages
}

# Форма числа: упрощённые правила Intl.PluralRules для известных языков.
function Get-PanelPluralForm([string]$Lang, $Count) {
    $n = 0.0
    if (-not [double]::TryParse([string]$Count, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$n)) { $n = 0.0 }
    $base = ($Lang -split '-')[0]
    switch ($base) {
        'ru' {
            if ($n -ne [Math]::Floor($n)) { return 'other' }
            $i = [Math]::Abs([long]$n)
            $mod10 = $i % 10; $mod100 = $i % 100
            if ($mod10 -eq 1 -and $mod100 -ne 11) { return 'one' }
            if ($mod10 -ge 2 -and $mod10 -le 4 -and ($mod100 -lt 12 -or $mod100 -gt 14)) { return 'few' }
            return 'many'
        }
        'en' { if ($n -eq 1) { return 'one' } else { return 'other' } }
        default { return 'other' }
    }
}

<#
.SYNOPSIS
    Фраза на языке панели: Get-PanelText 'ps.notice.sleep.asleep' @{ bot = 'mail'; minutes = 30 }.
    -Lang — другой язык вместо языка панели.
#>
function Get-PanelText {
    param(
        [Parameter(Mandatory = $true, Position = 0)][string]$Key,
        [Parameter(Position = 1)][hashtable]$Params,
        [string]$Lang
    )
    if (-not $Lang) { $Lang = Get-PanelLanguage }
    $value = $null
    $own = Get-PanelMessages $Lang
    if ($own.ContainsKey($Key)) { $value = $own[$Key] }
    elseif ($Lang -ne $script:panelFallbackLanguage) {
        $spare = Get-PanelMessages $script:panelFallbackLanguage
        if ($spare.ContainsKey($Key)) { $value = $spare[$Key] }
    }
    if ($null -eq $value) { return $Key }
    if ($value -is [hashtable]) {
        $form = Get-PanelPluralForm $Lang $(if ($Params) { $Params['count'] } else { 0 })
        $text = $(if ($value.ContainsKey($form)) { $value[$form] } elseif ($value.ContainsKey('other')) { $value['other'] } else { '' })
    }
    else { $text = [string]$value }
    if (-not $Params) { return $text }
    return [regex]::Replace($text, '\{([a-zA-Z0-9_]+)\}', {
        param($m)
        $name = $m.Groups[1].Value
        if ($Params.ContainsKey($name) -and $null -ne $Params[$name]) { return [string]$Params[$name] }
        return $m.Value
    })
}

# Подпись состояния агента на языке панели. Label — русская подпись строки (с
# числами, если они есть: «СБОЙ API 2/3», «ДУБЛЬ x2»): хвост после базовой подписи
# переносится в перевод, чтобы счётчик не пропадал.
function Get-PanelStateLabel([string]$Code, [string]$Label) {
    $key = "state.$Code.label"
    $translated = Get-PanelText $key
    if ($translated -eq $key) { return $Label }
    $base = Get-PanelText $key -Lang 'ru'
    if ($Label -and $base -ne $key -and $Label.StartsWith($base)) { return ($translated + $Label.Substring($base.Length)) }
    return $translated
}

function Get-PanelActionLabel([string]$Id) { return (Get-PanelText "action.$Id.label") }

# --- Подписи строки таблицы агентов -------------------------------------------
#
# В самой строке (Статус, Провайдер, launch-all.ps1) — русские значения: по ним
# работает автоматика, а в status.json подпись уходит по коду состояния.
function Get-RowStatusLabel($Row) { return (Get-PanelStateLabel ([string]$Row.StateCode) ([string]$Row.Статус)) }

function Get-RowProviderLabel($Row) {
    if ($Row.Kind -eq 'secretary' -or [string]$Row.Провайдер -eq 'Секретарь') { return (Get-PanelText 'ps.provider.secretary') }
    # Модель этой машины — словом панели, а не подписью таблицы «Local» (panel\engines.ps1).
    if (Get-Command Get-EngineDisplayLabel -CommandType Function -ErrorAction SilentlyContinue) {
        $engine = $(try { Get-RowEngine $Row } catch { $null })
        if ($engine) { return (Get-EngineDisplayLabel $engine) }
    }
    return [string]$Row.Провайдер
}

# Ячейка «Действие»: что сделает Enter.
function Get-RowActionText([bool]$Alive, [bool]$Enabled) {
    if ($Alive) { return ('[{0}]' -f (Get-PanelActionLabel 'stop')) }
    if (-not $Enabled) { return ('[{0}]' -f (Get-PanelStateLabel 'disabled' '')) }
    return ('[{0}]' -f (Get-PanelActionLabel 'start'))
}

# Сообщение об ошибке для строки уведомлений и ответа веб-панели.
function Format-PanelError([string]$Message) { return (Get-PanelText 'ps.error' @{ message = $Message }) }

# Текст — сообщение об ошибке (на любом из языков панели)?
function Test-PanelErrorText([string]$Text) {
    if (-not $Text) { return $false }
    foreach ($lang in @((Get-PanelLanguage), 'ru', $script:panelFallbackLanguage) | Select-Object -Unique) {
        $prefix = (Get-PanelText 'ps.error' @{ message = '' } -Lang $lang).TrimEnd()
        if ($prefix -and $Text.StartsWith($prefix)) { return $true }
    }
    return $false
}

# Убрать приставку «Ошибка:» любого языка.
function Remove-PanelErrorPrefix([string]$Text) {
    foreach ($lang in @((Get-PanelLanguage), 'ru', $script:panelFallbackLanguage) | Select-Object -Unique) {
        $prefix = (Get-PanelText 'ps.error' @{ message = '' } -Lang $lang).TrimEnd()
        if ($prefix -and $Text.StartsWith($prefix)) { return $Text.Substring($prefix.Length).TrimStart() }
    }
    return $Text
}
