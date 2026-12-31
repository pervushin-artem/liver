param(
    [Parameter(Mandatory = $true)]
    [string]$AgentDir
)

$ErrorActionPreference = 'Stop'
# Drop PowerShell 7 module paths before the first DPAPI cmdlet (panel\desktop-modules.ps1).
. (Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'panel\desktop-modules.ps1')
# Messages for the person are dictionary keys (locales/*/panel.json, ps.launcher.*),
# shown in the panel language.
. (Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'panel\i18n.ps1')
# Whatever this session inherited from another agent goes first (panel\agent-env.ps1).
. (Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'panel\agent-env.ps1')
Clear-ForeignAgentEnv
$AgentDir = [IO.Path]::GetFullPath($AgentDir)
$configFile = Join-Path $AgentDir 'agent.json'
$tokenFile = Join-Path $AgentDir 'token.dpapi'

if (-not (Test-Path -LiteralPath $configFile)) {
    throw (Get-PanelText 'ps.launcher.legacy.no_config' @{ path = $configFile })
}

$config = Get-Content -LiteralPath $configFile -Raw -Encoding UTF8 | ConvertFrom-Json
if ($config.enabled -eq $false) {
    Write-Host (Get-PanelText 'ps.launcher.legacy.disabled') -ForegroundColor Yellow
    return
}

# Keep one OS-owned handle open for the complete lifetime of this launcher and
# its foreground Node child. FileShare.None is released by Windows even after
# a crash, so there is no stale lock to guess at or delete. This closes the
# race where two panel/restart helpers both observe an absent bridge.pid and
# start two Telegram pollers for the same bot.
$stateDir = Join-Path $AgentDir 'state'
[IO.Directory]::CreateDirectory($stateDir) | Out-Null
$instanceLockFile = Join-Path $stateDir 'bridge.instance.lock'
$bridgeFileLock = $null
try {
    $bridgeFileLock = [IO.File]::Open(
        $instanceLockFile,
        [IO.FileMode]::OpenOrCreate,
        [IO.FileAccess]::ReadWrite,
        [IO.FileShare]::None
    )
}
catch [IO.IOException] {
    Write-Host (Get-PanelText 'ps.launcher.legacy.lock_busy') -ForegroundColor Yellow
    return
}

try {

$agentName = if ($config.name) { [string]$config.name } else { Split-Path $AgentDir -Leaf }
$tabPurpose = if ($config.tabTitle) { [string]$config.tabTitle } else { $agentName }
$modelLabel = if ($config.modelLabel) { [string]$config.modelLabel } elseif ($config.model) { [string]$config.model } else { 'Codex' }
$host.UI.RawUI.WindowTitle = "$tabPurpose - Codex $modelLabel"

function Set-TokenEnvironment([Security.SecureString]$SecureToken) {
    $tokenPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecureToken)
    try {
        $env:TELEGRAM_BOT_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($tokenPointer)
    }
    finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($tokenPointer)
    }
}

# The token comes from the agent's own file or from the person at the keyboard, never from
# the environment: an inherited one belongs to another agent.
if (Test-Path -LiteralPath $tokenFile) {
    $encryptedToken = (Get-Content -LiteralPath $tokenFile -Raw).Trim()
    $secureToken = $encryptedToken | ConvertTo-SecureString
    Set-TokenEnvironment $secureToken
}
else {
    Write-Host (Get-PanelText 'ps.launcher.first_run' @{ id = $agentName }) -ForegroundColor Cyan
    Write-Host (Get-PanelText 'ps.launcher.paste_token') -ForegroundColor Cyan
    $secureToken = Read-Host -AsSecureString
    $secureToken | ConvertFrom-SecureString | Set-Content -LiteralPath $tokenFile -Encoding Ascii
    Set-TokenEnvironment $secureToken
}

if ($config.allowedUserId) {
    $env:TELEGRAM_ALLOWED_USER_ID = [string]$config.allowedUserId
}
else {
    throw (Get-PanelText 'ps.launcher.legacy.no_allowed_user' @{ path = $configFile })
}

$runtimeSetting = if ($config.runtime) { [string]$config.runtime } else { $AgentDir }
$runtimeDir = if ([IO.Path]::IsPathRooted($runtimeSetting)) {
    [IO.Path]::GetFullPath($runtimeSetting)
}
else {
    [IO.Path]::GetFullPath((Join-Path $AgentDir $runtimeSetting))
}

$roleSetting = if ($config.roleFile) { [string]$config.roleFile } else { 'role.md' }
$roleFile = if ([IO.Path]::IsPathRooted($roleSetting)) {
    [IO.Path]::GetFullPath($roleSetting)
}
else {
    [IO.Path]::GetFullPath((Join-Path $AgentDir $roleSetting))
}

$env:CODEX_TELEGRAM_STATE_DIR = $stateDir
$env:CODEX_TELEGRAM_MODEL = if ($config.model) { [string]$config.model } else { 'gpt-6.2-sol' }
$effort = if ($config.effort) { [string]$config.effort } else { 'high' }
# The ladder comes from Codex itself (app-server `model/list`,
# supportedReasoningEfforts). The top rung, 'ultra', is maximum reasoning depth
# plus automatic task delegation. bridge.mjs validates the same set; the two
# lists are pinned to each other by tests/test-turn-effort.mjs.
if ($effort -notin @('minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra')) {
    throw (Get-PanelText 'ps.launcher.legacy.bad_setting' @{ name = 'effort'; value = $effort; path = $configFile })
}
$env:CODEX_TELEGRAM_EFFORT = $effort
$env:CODEX_TELEGRAM_WORKSPACE = [string]$config.workspace
$env:CODEX_TELEGRAM_ROLE_FILE = $roleFile
$env:CODEX_TELEGRAM_AGENT_NAME = $agentName
$sandbox = if ($config.sandbox) { [string]$config.sandbox } else { 'workspace-write' }
if ($sandbox -notin @('read-only', 'workspace-write', 'danger-full-access')) {
    throw (Get-PanelText 'ps.launcher.legacy.bad_setting' @{ name = 'sandbox'; value = $sandbox; path = $configFile })
}
$approvalPolicy = if ($config.approvalPolicy) { [string]$config.approvalPolicy } else { 'never' }
if ($approvalPolicy -notin @('untrusted', 'on-request', 'never')) {
    throw (Get-PanelText 'ps.launcher.legacy.bad_setting' @{ name = 'approvalPolicy'; value = $approvalPolicy; path = $configFile })
}
$networkAccess = if ($null -ne $config.networkAccess) { [bool]$config.networkAccess } else { $false }
$env:CODEX_TELEGRAM_SANDBOX = $sandbox
$env:CODEX_TELEGRAM_APPROVAL_POLICY = $approvalPolicy
$env:CODEX_TELEGRAM_NETWORK_ACCESS = if ($networkAccess) { 'true' } else { 'false' }

$bridge = Join-Path $runtimeDir 'bridge.mjs'
if (-not (Test-Path -LiteralPath $bridge)) {
    throw (Get-PanelText 'ps.launcher.no_bridge' @{ path = $bridge })
}

# Shared agent-console guards (panel\agent-instance.ps1, panel\agent-config.ps1):
# one instance per agent dir and per bot token, access list checked against the
# owner-approved one, and the agent guide for the model.
$consoleRepo = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
. (Join-Path $consoleRepo 'panel\agent-config.ps1')
. (Join-Path $consoleRepo 'panel\agent-instance.ps1')
$instanceLock = Enter-AgentInstanceLock $AgentDir $env:TELEGRAM_BOT_TOKEN
if (-not $instanceLock.Acquired) {
    Write-Host (Get-PanelText 'ps.launcher.legacy.already_running') -ForegroundColor Yellow
    Start-Sleep -Seconds 8
    return
}
$existingBridge = Find-CodexBridgeProcess (Get-AgentProcessSnapshotTable) $AgentDir
if ($existingBridge) {
    Exit-AgentInstanceLock $instanceLock
    Write-Host (Get-PanelText 'ps.launcher.legacy.unlocked_copy' @{ pid = $existingBridge.ProcessId }) -ForegroundColor Yellow
    Start-Sleep -Seconds 8
    return
}
# Agent marker and Windows job: whatever the agent starts is cleaned up with it (panel\agent-job.ps1).
Join-AgentJob $instanceLock (Split-Path $AgentDir -Leaf) (Join-Path $AgentDir 'launch.log')
$accessGate = Invoke-AgentAccessGate -Kind codex -Dir $AgentDir -Token $env:TELEGRAM_BOT_TOKEN
if (-not $accessGate.Start) {
    Exit-AgentInstanceLock $instanceLock
    Write-Host (Get-PanelText 'ps.launcher.access' @{ message = $accessGate.Message }) -ForegroundColor Red
    # Not Read-Host: in a Liver console nobody may press Enter, and a console waiting
    # forever would look like a running agent (the next start would be refused).
    Start-Sleep -Seconds 8
    return
}
# The access gate may have reverted agent.json to the approved list.
$config = Get-Content -LiteralPath $configFile -Raw -Encoding UTF8 | ConvertFrom-Json
# With 2FA the user comes from what the gate checked, not from a second read of the file.
$env:TELEGRAM_ALLOWED_USER_ID = $(if ($accessGate.Enforced) { [string]($accessGate.Snapshot | ConvertFrom-Json).allowedUserId } else { [string]$config.allowedUserId })
# Agent guide (console-core\agent-guide.md): what the agent is and can do beyond its role.
# A legacy agent is outside the registry, so its project is its workspace only.
# Usage snapshot: the bridge mirrors it into state\usage before each turn (the
# sandbox may close the console home), and the guide's command reads the mirror.
$env:AGENT_CONSOLE_EXTRA_INSTRUCTIONS = Get-AgentGuide -Engine codex -AgentId (Split-Path $AgentDir -Leaf) -ProjectId '' -ProjectDir ([string]$config.workspace) -ConsoleHome (Join-Path $stateDir 'usage')
$env:CODEX_TELEGRAM_USAGE_SOURCE = Join-Path (Get-AgentConsoleHome) 'usage.json'

Set-Location -LiteralPath $runtimeDir
try { node $bridge }
finally { Exit-AgentInstanceLock $instanceLock }
Write-Host ("`n" + (Get-PanelText 'ps.launcher.bridge_stopped')) -ForegroundColor Yellow
}
finally {
    $bridgeFileLock.Dispose()
}
