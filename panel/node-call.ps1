# Вызов node со сроком — один для лаунчеров агентов (Invoke-LauncherNode, подключает agent-config.ps1) и
# супервизора (Invoke-Node в supervisor-node.ps1): зависший node снимается, и запуск агента или цикл идёт
# дальше. Что значит «не ответило», решает вызывающий.

# Аргумент для командной строки Windows (правила CommandLineToArgvW): в кавычках обратные
# косые перед кавычкой и в конце удваиваются — иначе `"C:\x y\"` съел бы закрывающую кавычку
# и склеился со следующим аргументом.
function ConvertTo-CommandLineArgument([string]$Value) {
    if ($Value -notmatch '[\s";]') { return $Value }
    $escaped = [regex]::Replace($Value, '(\\*)"', { param($m) $m.Groups[1].Value * 2 + '\"' })
    $escaped = [regex]::Replace($escaped, '(\\+)$', { param($m) $m.Groups[1].Value * 2 })
    return '"' + $escaped + '"'
}

# { Code — код выхода, $null — не запустился или не уложился в срок (снят); Lines, Errors — непустые строки вывода
# и stderr }. $Start — чем запускать: программа и строка аргументов → процесс с каналами ввода и вывода.
function Invoke-NodeProcess([scriptblock]$Start, [string[]]$Arguments, [int]$TimeoutSeconds) {
    $answer = [pscustomobject]@{ Code = $null; Lines = @(); Errors = @() }
    $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $node) { return $answer }
    $process = $null
    try {
        $process = & $Start $node.Source (@($Arguments | ForEach-Object { ConvertTo-CommandLineArgument $_ }) -join ' ')
        $process.StandardInput.Close()
        $output = $process.StandardOutput.ReadToEndAsync()
        $problems = $process.StandardError.ReadToEndAsync()   # не читать — node встал бы на полном канале
        if (-not $process.WaitForExit($TimeoutSeconds * 1000)) { $process.Kill(); return $answer }
        $lines = { param($Read) if ($Read.Wait(2000)) { $Read.Result -split '\r?\n' | ForEach-Object { $_.Trim() } | Where-Object { $_ } } }
        $answer.Lines = @(& $lines $output)
        $answer.Errors = @(& $lines $problems)
        $answer.Code = $process.ExitCode
        return $answer
    }
    catch { return $answer }   # не запустился или вышел, пока его снимали
    finally { if ($process) { $process.Dispose() } }
}

# Вызов ядра из лаунчера — в его же окружении: оно уже вычищено (Clear-ForeignAgentEnv), а токен и настройки своего
# агента ядру нужны. Срок — с запасом: при старте машины агенты поднимаются разом.
function Invoke-LauncherNode([string[]]$Arguments, [int]$TimeoutSeconds = 60) {
    return (Invoke-NodeProcess {
        param($Program, $Line)
        $info = New-Object Diagnostics.ProcessStartInfo
        $info.FileName = $Program
        $info.Arguments = $Line
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.RedirectStandardInput = $true
        $info.RedirectStandardOutput = $true
        $info.RedirectStandardError = $true
        $info.StandardOutputEncoding = New-Object Text.UTF8Encoding $false
        $info.StandardErrorEncoding = New-Object Text.UTF8Encoding $false
        return [Diagnostics.Process]::Start($info)
    } $Arguments $TimeoutSeconds)
}
