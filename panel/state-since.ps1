# С какого момента агент простаивает и с какого момента он в нынешнем состоянии — когда
# супервизор видит его впервые (после своего запуска или перезапуска).
#
# Та же таблица, что console-core/state-since.mjs (там — почему так и что было раньше);
# равенство держат общие случаи tests/fixtures/state-since-cases.json, их проверяют
# tests/Test-AgentStatus.ps1 и tests/test-state-since.mjs. Коротко:
#   - простой — последний ход или сообщение, но не раньше запуска процесса агента и не позже
#     сейчас; не известно одно из двух — $null;
#   - «на связи» — с запуска процесса;
#   - прочее — запись о входе в этот класс в истории агента, если последний класс тот же;
#     класс running («работает» и «простаивает») — неизвестно.
#
# Время возвращается местным ([datetime] Local): с ним вычитают Get-Date, а вычитание
# DateTime на Kind не смотрит.

function ConvertTo-UtcMoment($Value) {
    if ($null -eq $Value) { return $null }
    if ($Value -is [datetime]) { return $Value.ToUniversalTime() }
    if ($Value -is [DateTimeOffset]) { return $Value.UtcDateTime }
    $text = [string]$Value
    if (-not $text) { return $null }
    $parsed = [DateTimeOffset]::MinValue
    if ([DateTimeOffset]::TryParse($text, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeUniversal, [ref]$parsed)) { return $parsed.UtcDateTime }
    return $null
}

function Get-AgentIdleStart($LastActivity, $ProcessStart, $Now) {
    $last = ConvertTo-UtcMoment $LastActivity
    $start = ConvertTo-UtcMoment $ProcessStart
    $current = ConvertTo-UtcMoment $Now
    if ($null -eq $last -or $null -eq $start -or $null -eq $current) { return $null }
    $at = $(if ($last -gt $start) { $last } else { $start })
    if ($at -gt $current) { $at = $current }
    return $at.ToLocalTime()
}

# $Class — класс состояния для истории (поле history в agent-states.json); $History — последняя
# запись класса из истории агента: @{ State; Time } или $null. Ответ: @{ At; Approx }, At = $null — неизвестно.
function Get-AgentFirstSightSince([string]$State, [string]$Class, $Now, $LastActivity, $ProcessStart, $History) {
    if ($State -eq 'idle') { return @{ At = (Get-AgentIdleStart $LastActivity $ProcessStart $Now); Approx = $false } }
    $current = ConvertTo-UtcMoment $Now
    if ($State -eq 'online') {
        $start = ConvertTo-UtcMoment $ProcessStart
        if ($null -eq $start -or $null -eq $current) { return @{ At = $null; Approx = $false } }
        if ($start -gt $current) { $start = $current }
        return @{ At = $start.ToLocalTime(); Approx = $false }
    }
    if ($Class -and $Class -ne 'running' -and $History -and [string]$History.State -ceq $Class) {
        $recorded = ConvertTo-UtcMoment $History.Time
        if ($null -ne $recorded -and $null -ne $current) {
            if ($recorded -gt $current) { $recorded = $current }
            return @{ At = $recorded.ToLocalTime(); Approx = $true }
        }
    }
    return @{ At = $null; Approx = $true }
}

# Когда запущен процесс (из снимка процессов Win32_Process супервизора). Не узнали — $null.
function Get-SnapshotProcessStart($ById, [int]$ProcessId) {
    if ($ProcessId -le 0 -or -not $ById) { return $null }
    $process = $ById[$ProcessId]
    if ($process -and $process.CreationDate) { return [datetime]$process.CreationDate }
    return $null
}
