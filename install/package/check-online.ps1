# Проверка сети для установочного файла Windows (windows.iss, до раскладки программы): установка
# доводит Liver до последней правки с GitHub (console-core/install-finish.mjs), без сети она не
# начинается. Проверяет тот же git, что потом обновляет (свой git установщика, извлечённый во
# временную папку: -Git), и с тем же окружением: прокси системы для адреса GitHub — переменной
# HTTPS_PROXY, если у git нет своего http.proxy и переменная не задана (как gitProxyEnv в
# console-core/git-exec.mjs). Git не извлёкся — запасная проверка Invoke-WebRequest.
# Код 0 — GitHub отвечает, 1 — нет.
param([Parameter(Mandatory = $true)][string]$Url, [string]$Git = '')
$ErrorActionPreference = 'Stop'
$script:Proxy = ''

function Invoke-LiverGit([string[]]$Arguments, [int]$TimeoutMs) {
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $Git
    $info.Arguments = ($Arguments | ForEach-Object { '"' + $_ + '"' }) -join ' '
    $info.WorkingDirectory = [IO.Path]::GetTempPath()
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.EnvironmentVariables['GIT_TERMINAL_PROMPT'] = '0'
    if ($script:Proxy) { $info.EnvironmentVariables['HTTPS_PROXY'] = $script:Proxy }
    $process = [Diagnostics.Process]::Start($info)
    $out = $process.StandardOutput.ReadToEndAsync()
    $err = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit($TimeoutMs)) {
        try { $process.Kill() } catch { <# уже вышел сам — ответ тот же: нет связи #> }
        return @{ Code = -1; Out = ''; Err = "git: no answer in $([int]($TimeoutMs / 1000)) s" }
    }
    $process.WaitForExit()
    return @{ Code = $process.ExitCode; Out = $out.Result; Err = $err.Result }
}

try {
    # Ответ git — 0 (есть связь) или его отказ (128 — нет связи, 2 — нет ветки, -1 — нет ответа);
    # иное (git не запустился, упал без библиотеки) — сломан сам git: сеть проверяется запасным путём.
    if ($Git -and (Test-Path -LiteralPath $Git)) {
        $answer = $null
        try {
            $preset = @('HTTPS_PROXY', 'ALL_PROXY') | Where-Object { [Environment]::GetEnvironmentVariable($_) }
            if (-not $preset) {
                $own = Invoke-LiverGit @('config', '--get-urlmatch', 'http.proxy', $Url) 15000
                if ($own.Code -ne 0) {
                    try {
                        $target = [Uri]$Url
                        $system = [Net.WebRequest]::GetSystemWebProxy().GetProxy($target)
                        if ($system -and $system.Authority -ne $target.Authority) { $script:Proxy = $system.AbsoluteUri.TrimEnd('/') }
                    }
                    catch { $script:Proxy = '' }
                }
            }
            $answer = Invoke-LiverGit @('ls-remote', '--exit-code', $Url, 'refs/heads/main') 60000
        }
        catch { $answer = $null; [Console]::Error.WriteLine($_.Exception.Message) }
        if ($answer -and $answer.Code -eq 0) { exit 0 }
        if ($answer -and @(128, 2, -1) -contains $answer.Code) {
            [Console]::Error.WriteLine(([string]$answer.Err).Trim())
            exit 1
        }
    }
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -UseBasicParsing -TimeoutSec 30 -Uri ($Url + '/info/refs?service=git-upload-pack') | Out-Null
    exit 0
}
catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
