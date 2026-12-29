param(
    [Parameter(Mandatory = $true)][string]$AgentDir,
    [Parameter(Mandatory = $true)][string]$DefaultModel,
    # Режим «сессия на чат» (docs/ЧАТЫ.md): общей сессии нет, session.id не создаётся.
    [switch]$ModelOnly,
    # Проверка без запуска (лаунчер -DryRun): не заводит session.id. Иначе пробный прогон
    # заводил новый session.id, и следующий настоящий запуск не возвращал агенту его
    # разговор (случай 06.11.2026).
    [switch]$NoWrite
)

# Маркеры «я запущен внутри другой сессии Claude Code». Они наследуются, если
# панель подняли из-под Claude Code (например, из панели расширения в VSCode), и
# тогда новый агент считает себя ДОЧЕРНЕЙ сессией: транскрипт не сохраняется
# («Transcript saving is off — inherited CLAUDE_CODE_CHILD_SESSION marker»).
# Для панели это не косметика: статус агента читается ИЗ транскрипта, и без него
# живой агент навсегда выглядел бы простаивающим. Поймано исполнением 2026-08-07.
# Чистим только маркеры личности процесса — пользовательские настройки CLAUDE_*
# не трогаем.
$inheritedSessionMarkers = @(
    'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT',
    'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_AGENT_SDK_VERSION',
    'CLAUDE_CODE_ENABLE_TASKS', 'CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING'
)
$clearedMarkers = @()
foreach ($marker in $inheritedSessionMarkers) {
    if (Test-Path -LiteralPath "env:$marker") {
        $clearedMarkers += $marker
        Remove-Item -LiteralPath "env:$marker" -ErrorAction SilentlyContinue
    }
}
if ($clearedMarkers.Count -gt 0) {
    # Словарь — в область этого скрипта, даже если лаунчер его уже подключил: $script:
    # в функциях i18n.ps1 — область вызывающего скрипта, а здесь она своя.
    . (Join-Path $PSScriptRoot 'i18n.ps1')
    Write-Host (Get-PanelText 'ps.launcher.cleared_markers' @{ markers = ($clearedMarkers -join ', ') }) -ForegroundColor DarkGray
}

# Знакомые модели — нынешние и прошлые (console-core\claude-models.json): агента на прошлой
# модели лаунчер не переводит на новую сам, это решение владельца.
. (Join-Path $PSScriptRoot 'claude-models.ps1')
$AgentDir = [IO.Path]::GetFullPath($AgentDir)
$modelFile = Join-Path $AgentDir 'model.txt'
$sessionFile = Join-Path $AgentDir 'session.id'

# Модель — из реестра (DefaultModel). Раньше первым читался model.txt, который лаунчер
# сам писал при первом запуске, и смена модели в реестре не действовала никогда: агенты
# месяцами сидели на модели, с которой их завели (06.11.2026). model.txt теперь — копия
# для показа и запасной вариант, если в реестре модели нет.
$model = ([string]$DefaultModel).Trim().ToLowerInvariant()
if (-not (Test-ClaudeModelKnown $model) -and (Test-Path -LiteralPath $modelFile)) {
    $model = (Get-Content -LiteralPath $modelFile -Raw).Trim().ToLowerInvariant()
}
if (-not (Test-ClaudeModelKnown $model)) { $model = Get-ClaudeDefaultModel }
$current = if (Test-Path -LiteralPath $modelFile) { (Get-Content -LiteralPath $modelFile -Raw).Trim() } else { '' }
if ($current -ne $model) { Set-Content -LiteralPath $modelFile -Value $model -Encoding Ascii -NoNewline }

if ($ModelOnly) { return [pscustomobject]@{ Model = $model; SessionId = $null; SessionArgs = @(); IsResume = $false } }

$sessionId = $null
if (Test-Path -LiteralPath $sessionFile) {
    $candidate = (Get-Content -LiteralPath $sessionFile -Raw).Trim()
    if ($candidate -match '^[0-9a-fA-F-]{36}$') { $sessionId = $candidate }
}

$canResume = $false
if ($sessionId) {
    $transcript = Get-ChildItem -LiteralPath (Join-Path $env:USERPROFILE '.claude\projects') -Recurse -File -Filter "$sessionId.jsonl" -ErrorAction SilentlyContinue | Select-Object -First 1
    $canResume = $null -ne $transcript
}

if (-not $canResume) {
    $sessionId = [guid]::NewGuid().ToString()
    if (-not $NoWrite) { Set-Content -LiteralPath $sessionFile -Value $sessionId -Encoding Ascii -NoNewline }
}

[pscustomobject]@{
    Model       = $model
    SessionId   = $sessionId
    SessionArgs = $(if ($canResume) { @('--resume', $sessionId) } else { @('--session-id', $sessionId) })
    IsResume    = $canResume
}
