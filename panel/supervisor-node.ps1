# Вызовы ядра (node) из цикла супервизора — все со сроком: зависший node снимается, и цикл идёт дальше.
# Процесс — с чистым окружением (Start-ScrubbedProcess): переменная агента, унаследованная панелью, сузила бы
# ответ ядра до него одного. Что значит «не ответило», решает вызывающий.
# Модуль супервизора Windows: подключается точкой из panel\launch-all.ps1 и держит только
# функции — состояние ($script:… и настройки) заводит launch-all.ps1 до первого вызова.

# { Code — код выхода, $null — не запустился или не уложился в срок (снят); Lines, Errors } — node-call.ps1.
function Invoke-Node([string[]]$Arguments, [int]$TimeoutSeconds = 10) {
    return (Invoke-NodeProcess { param($Program, $Line) Start-ScrubbedProcess $Program $Line -NoWindow -Piped } $Arguments $TimeoutSeconds)
}

# Короткий вопрос ядру: строки вывода. Ничего — не ответило или вышло с ошибкой.
function Invoke-NodeLines([string[]]$Arguments, [int]$TimeoutSeconds = 10) {
    $answer = Invoke-Node $Arguments $TimeoutSeconds
    if ($answer.Code -eq 0) { return @($answer.Lines) }
}

# Команда ядра с ответом JSON: вход (--input) и ответ (--json-out) — файлами UTF-8, текст задания через
# командную строку не идёт. Ответ — и при коде ошибки: причину ядро пишет в него же. Не ответило — $null.
function Invoke-NodeJson([string[]]$Arguments, $InputObject = $null, [int]$TimeoutSeconds = 30) {
    $stamp = [guid]::NewGuid().ToString('N')
    $in = Join-Path ([IO.Path]::GetTempPath()) "panel-node-in-$stamp.json"
    $out = Join-Path ([IO.Path]::GetTempPath()) "panel-node-out-$stamp.json"
    try {
        $argv = @($Arguments) + @('--json-out', $out)
        if ($null -ne $InputObject) {
            [IO.File]::WriteAllText($in, (ConvertTo-Json -InputObject $InputObject -Depth 8 -Compress), (New-Object Text.UTF8Encoding $false))
            $argv += @('--input', $in)
        }
        $null = Invoke-Node $argv $TimeoutSeconds
        if (-not [IO.File]::Exists($out)) { return $null }
        return ([IO.File]::ReadAllText($out, [Text.Encoding]::UTF8) | ConvertFrom-Json)
    }
    finally { foreach ($file in @($in, $out)) { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue } }
}
