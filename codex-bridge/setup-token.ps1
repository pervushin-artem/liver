# Разовая настройка токена Codex-агента: -AgentDir <каталог агента в %USERPROFILE%\.codex\channels>.
param(
    [Parameter(Mandatory = $true)][string]$AgentDir
)

$ErrorActionPreference = 'Stop'
# Каталоги модулей PowerShell 7 из PSModulePath — прочь до первого ConvertTo-SecureString (panel\desktop-modules.ps1).
. (Join-Path (Split-Path $PSScriptRoot -Parent) 'panel\desktop-modules.ps1')
$host.UI.RawUI.WindowTitle = 'Codex Telegram - one-time secure setup'

$root = [IO.Path]::GetFullPath($AgentDir)
$agentName = Split-Path $root -Leaf
$tokenFile = Join-Path $root 'token.dpapi'
$launcher = Join-Path $root 'launch.ps1'

Write-Host 'One-time setup: paste the Telegram bot token and press Enter (input is hidden):' -ForegroundColor Cyan
$secureToken = Read-Host -AsSecureString
$secureToken | ConvertFrom-SecureString | Set-Content -LiteralPath $tokenFile -Encoding Ascii
Write-Host 'Token encrypted with Windows DPAPI for the current Windows user.' -ForegroundColor Green

$nodes = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*bridge.mjs*' }
foreach ($node in $nodes) {
    $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $($node.ParentProcessId)" -ErrorAction SilentlyContinue
    if ($parent -and $parent.CommandLine -like "*$agentName*launch*") {
        Stop-Process -Id $node.ProcessId -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 500
        Stop-Process -Id $parent.ProcessId -ErrorAction SilentlyContinue
    }
}

Start-Process powershell -ArgumentList '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', $launcher | Out-Null
Write-Host 'Codex Telegram bridge restarted. Future launches are automatic.' -ForegroundColor Green
Start-Sleep -Seconds 2
