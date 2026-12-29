# Проверка сети для установочного файла Windows (windows.iss, до раскладки программы): установка
# доводит Liver до последней правки с GitHub (console-core/install-finish.mjs), без сети она не
# начинается. Код 0 — GitHub отвечает, 1 — нет.
param([Parameter(Mandatory = $true)][string]$Url)
$ErrorActionPreference = 'Stop'
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -UseBasicParsing -TimeoutSec 30 -Uri $Url | Out-Null
    exit 0
}
catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
