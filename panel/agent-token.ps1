# Токен бота из .env каталога агента Claude — одно правило у супервизора (agent-sleep.ps1) и лаунчера
# (agent-instance.ps1: токен входит хэшем в имя замка), то же, что botTokenIn в console-core\envfile.mjs.
# Это правило плагина Telegram (server.ts, /^(\w+)=(.*)$/): имя с начала строки и «=» без пробелов вокруг;
# «TELEGRAM_BOT_TOKEN = x» плагин не видит — и панель тоже. Нет файла или строки — ''; не прочитался —
# исключение: лаунчеру нельзя стартовать без замка на бота.
function Get-ClaudeStateDirToken([string]$StateDir) {
    $file = Join-Path $StateDir '.env'
    if (-not (Test-Path -LiteralPath $file)) { return '' }
    foreach ($line in @([IO.File]::ReadAllText($file) -split "`r?`n")) {
        if ($line -cmatch '^TELEGRAM_BOT_TOKEN=(\S+)') { return $matches[1] }
    }
    return ''
}
