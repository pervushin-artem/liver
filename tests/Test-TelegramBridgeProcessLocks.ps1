. (Join-Path $PSScriptRoot 'helpers\StrictCommands.ps1')
. (Join-Path (Split-Path $PSScriptRoot -Parent) 'panel\log-file.ps1')   # Read-SharedText: файл, который пишет другой процесс
$ErrorActionPreference = 'Stop'

$failed = 0
$passed = 0

function Assert-True([string]$Name, [bool]$Condition, [string]$Details = '') {
    if ($Condition) {
        $script:passed++
        Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green
    }
    else {
        $script:failed++
        Write-Host ("  FAIL {0}{1}" -f $Name, $(if ($Details) { ": $Details" } else { '' })) -ForegroundColor Red
    }
}

$repoRoot = Split-Path $PSScriptRoot -Parent
$launcher = Join-Path $repoRoot 'agents\codex\launch-telegram-agent.ps1'
$root = Join-Path ([IO.Path]::GetTempPath()) ("codex-bridge-locks-{0}" -f [Guid]::NewGuid().ToString('N'))
$agentDir = Join-Path $root 'agent'
$runtimeDir = Join-Path $root 'runtime'
$stateDir = Join-Path $agentDir 'state'
[IO.Directory]::CreateDirectory($runtimeDir) | Out-Null
[IO.Directory]::CreateDirectory($stateDir) | Out-Null
$foreignNames = @('TELEGRAM_BOT_TOKEN', 'AGENT_CONSOLE_CHAT_KEY', 'LIVER_AGENT_ID')
$previous = @{}
foreach ($name in $foreignNames) { $previous[$name] = [Environment]::GetEnvironmentVariable($name) }
# Своя пустая папка панели: иначе лаунчер видит 2FA этой машины и не поднимает
# мост с неодобренным списком (тест зависел от того, на какой машине его гоняют).
$previousHome = $env:AGENT_CONSOLE_HOME
$env:AGENT_CONSOLE_HOME = Join-Path $root 'home'
$slowOld = $null
$slowNewPid = $null
$heldParentLock = $null

try {
    $config = [ordered]@{
        enabled = $true
        name = 'lock-test'
        tabTitle = 'lock-test'
        runtime = $runtimeDir
        workspace = $root
        allowedUserId = '1'
        roleFile = (Join-Path $agentDir 'role.md')
        model = 'gpt-5.6-sol'
        effort = 'low'
        sandbox = 'danger-full-access'
        approvalPolicy = 'never'
        networkAccess = $true
    } | ConvertTo-Json
    [IO.File]::WriteAllText((Join-Path $agentDir 'agent.json'), $config, (New-Object Text.UTF8Encoding $false))
    [IO.File]::WriteAllText((Join-Path $agentDir 'role.md'), 'test role', (New-Object Text.UTF8Encoding $false))
    $fakeBridge = @'
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(join(process.env.CODEX_TELEGRAM_STATE_DIR, "env.json"), JSON.stringify([process.env.TELEGRAM_BOT_TOKEN, process.env.AGENT_CONSOLE_CHAT_KEY ?? "", process.env.LIVER_AGENT_ID]));
appendFileSync(join(process.env.CODEX_TELEGRAM_STATE_DIR, "starts.log"), "start\n");
await new Promise((resolve) => setTimeout(resolve, 2500));
'@
    [IO.File]::WriteAllText((Join-Path $runtimeDir 'bridge.mjs'), $fakeBridge, (New-Object Text.UTF8Encoding $false))

    Write-Host 'Inherited variables of another agent stay out:' -ForegroundColor Cyan
    $env:TELEGRAM_BOT_TOKEN = 'token-of-another-agent'
    $env:AGENT_CONSOLE_CHAT_KEY = 'another-chat'
    $env:LIVER_AGENT_ID = 'another-agent'
    $tokenFile = Join-Path $agentDir 'token.dpapi'
    # No token file and nobody to type one: the launcher must fail, not adopt the inherited token.
    $orphan = Start-Process -FilePath 'powershell.exe' `
        -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $launcher, '-AgentDir', $agentDir) `
        -RedirectStandardOutput (Join-Path $root 'orphan.out') -RedirectStandardError (Join-Path $root 'orphan.err') -PassThru -WindowStyle Hidden
    $orphan | Wait-Process -Timeout 30
    Assert-True 'inherited token is not written to token.dpapi' (-not (Test-Path -LiteralPath $tokenFile))
    Assert-True 'and no bridge starts with it' (-not (Test-Path -LiteralPath (Join-Path $stateDir 'starts.log')))
    ConvertTo-SecureString 'own-token' -AsPlainText -Force | ConvertFrom-SecureString | Set-Content -LiteralPath $tokenFile -Encoding Ascii

    Write-Host 'Central launcher permits exactly one bridge:' -ForegroundColor Cyan
    $firstOut = Join-Path $root 'first.out'
    $firstErr = Join-Path $root 'first.err'
    $secondOut = Join-Path $root 'second.out'
    $secondErr = Join-Path $root 'second.err'
    $first = Start-Process -FilePath 'powershell.exe' `
        -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $launcher, '-AgentDir', $agentDir) `
        -RedirectStandardOutput $firstOut -RedirectStandardError $firstErr -PassThru -WindowStyle Hidden

    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    $startsFile = Join-Path $stateDir 'starts.log'
    while (-not (Test-Path -LiteralPath $startsFile) -and [DateTime]::UtcNow -lt $deadline) {
        Start-Sleep -Milliseconds 50
    }
    Assert-True 'first bridge started' (Test-Path -LiteralPath $startsFile)

    $seen = (Read-SharedText (Join-Path $stateDir 'env.json')) | ConvertFrom-Json
    Assert-True 'bridge got its own token, marker and no foreign chat' (($seen -join '|') -eq 'own-token||agent') 'env.json differs'

    $second = Start-Process -FilePath 'powershell.exe' `
        -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $launcher, '-AgentDir', $agentDir) `
        -RedirectStandardOutput $secondOut -RedirectStandardError $secondErr -PassThru -WindowStyle Hidden
    $second | Wait-Process -Timeout 10
    $second.Refresh()
    Assert-True 'competing launcher exits without starting a bridge' ($second.ExitCode -eq 0)
    $secondText = if (Test-Path -LiteralPath $secondOut) { Read-SharedText $secondOut } else { '' }
    Assert-True 'competing launcher reports the reason' ($secondText -match 'already running or starting') $secondText

    $first | Wait-Process -Timeout 10
    $first.Refresh()
    $starts = @((Read-SharedText $startsFile) -split '\r?\n' | Where-Object { $_ -eq 'start' })
    Assert-True 'two launchers created exactly one Node bridge' ($starts.Count -eq 1) ("starts={0}" -f $starts.Count)

}
finally {
    if ($null -ne $heldParentLock) { $heldParentLock.Dispose() }
    if ($slowNewPid) {
        Stop-Process -Id $slowNewPid -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 250
    }
    if ($null -ne $slowOld -and -not $slowOld.HasExited) {
        Stop-Process -Id $slowOld.Id -Force -ErrorAction SilentlyContinue
    }
    if ($null -eq $previousHome) { Remove-Item Env:AGENT_CONSOLE_HOME -ErrorAction SilentlyContinue }
    else { $env:AGENT_CONSOLE_HOME = $previousHome }
    foreach ($name in $foreignNames) { [Environment]::SetEnvironmentVariable($name, $previous[$name]) }
    if (Test-Path -LiteralPath $root) {
        Remove-Item -LiteralPath $root -Recurse -Force
    }
}

Write-Host ''
if ($failed -gt 0) {
    Write-Host ("FAILED: {0}, passed: {1}" -f $failed, $passed) -ForegroundColor Red
    exit 1
}
Write-Host ("All checks passed: {0}" -f $passed) -ForegroundColor Green
exit 0
