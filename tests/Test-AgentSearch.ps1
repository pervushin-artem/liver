# Поиск процессов агентов со стороны PowerShell: Get-ClaudeAgentInfo (panel\supervisor-agent-state.ps1),
# Find-CodexBridgeProcess и Find-SecretaryBridgeProcess(es) (panel\agent-instance.ps1) — на тех же
# золотых наборах, что у службы Node (tests\test-agent-search.mjs):
# tests\fixtures\supervisor-parity\agent-search.json. Только данные: снимок процессов подменён,
# настоящие — лишь файлы с номерами во временном каталоге.
$ErrorActionPreference = 'Stop'
$sourceRoot = Split-Path $PSScriptRoot -Parent
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
. (Join-Path $sourceRoot 'panel\agent-config.ps1')
. (Join-Path $sourceRoot 'panel\agent-instance.ps1')

$failed = 0
$passed = 0
function Assert-Equal([string]$Name, $Actual, $Expected) {
    if ("$Actual" -eq "$Expected") { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}: получено '{1}', ожидалось '{2}'" -f $Name, $Actual, $Expected) -ForegroundColor Red }
}

$ast = Get-SupervisorAst $sourceRoot
foreach ($name in @('Get-ClaudeAgentInfo', 'Test-ClaudeSessionProcess', 'Test-ConsoleHolderCommandLine')) {
    $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
    . ([scriptblock]::Create($fn.Extent.Text))
}
# Что супервизор заводит в launch-all.ps1; свежесть статуса роутера проверяет Test-AgentStatus.
$repoRoot = 'C:\panel'
$claudeLauncher = Join-Path $repoRoot 'agents\claude\launch.ps1'
$consoleHostStart = Join-Path $repoRoot 'console-host\start.mjs'
$script:rows = @{}
$script:routerPid = 0
function Get-ProcessSnapshot { return [pscustomobject]@{ ById = $script:rows } }
function Read-ChatRouterStatus([string]$Dir, [int]$ProcessId, $Engine) { if ($ProcessId -eq $script:routerPid) { return [pscustomobject]@{ pid = $ProcessId } } }

# Замок занят у того, чей держатель назван набором: сам мьютекс проверяет Test-AgentInstance.
$script:heldDirs = @{}
function Test-AgentInstanceLockHeld([string]$StateDir) { return [bool]$script:heldDirs[$StateDir] }

function Get-ItemId($Process) { if ($Process) { return [int]$Process.ProcessId } return 0 }

$golden = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'fixtures\supervisor-parity\agent-search.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
Assert-Equal 'золотые наборы прочитаны' (@($golden.cases).Count -ge 10) $true
$now = Get-Date
foreach ($case in @($golden.cases)) {
    Write-Host ('Набор «{0}»:' -f $case.name) -ForegroundColor Cyan
    $root = New-TestTempDir 'ac-search'
    try {
        $place = { param($text) $text.Replace('{root}', $repoRoot).Replace('{home}', $root) }
        $script:rows = @{}
        foreach ($p in @($case.processes)) {
            $script:rows[[int]$p.pid] = [pscustomobject]@{ ProcessId = [int]$p.pid; ParentProcessId = [int]$p.ppid; Name = $p.name; CommandLine = (& $place $p.command); CreationDate = $now.AddMinutes(-$p.minutesAgo) }
        }
        foreach ($agent in @($case.agents)) {
            $dir = & $place $agent.dir
            $label = '{0} {1}' -f $agent.kind, $(if ($agent.id) { $agent.id } else { Split-Path $dir -Leaf })
            $files = @{ 'bot.pid' = $agent.plugin; $(if ($agent.kind -eq 'codex') { 'state\bridge.pid' } else { 'bridge.pid' }) = $agent.bridge }
            foreach ($file in @($files.Keys | Where-Object { $files[$_] })) {
                $path = Join-Path $dir $file
                New-Item -ItemType Directory -Force -Path (Split-Path $path -Parent) | Out-Null
                [IO.File]::WriteAllText($path, [string]$files[$file].pid)
                [IO.File]::SetLastWriteTime($path, $now.AddMinutes(-$files[$file].minutesAgo))
            }
            if ($agent.holder) {
                New-Item -ItemType Directory -Force -Path $dir | Out-Null
                [IO.File]::WriteAllText((Join-Path $dir 'instance.json'), (@{ pid = [int]$agent.holder.pid; started = $now.AddMinutes(-$agent.holder.minutesAgo).ToString('o'); launcher = '' } | ConvertTo-Json -Compress))
                $script:heldDirs[$dir] = $true
            }
            if ($agent.kind -eq 'codex') { Assert-Equal $label (Get-ItemId (Find-CodexBridgeProcess $script:rows $dir)) $agent.want; continue }
            if ($agent.kind -eq 'secretary') {
                Assert-Equal "${label}: мост" (Get-ItemId (Find-SecretaryBridgeProcess $script:rows $dir)) $agent.want.primary
                Assert-Equal "${label}: все копии" (@(Find-SecretaryBridgeProcesses $script:rows $dir | ForEach-Object { $_.ProcessId }) -join ',') (@($agent.want.copies) -join ',')
                continue
            }
            $script:routerPid = [int]$agent.routerPid
            $info = Get-ClaudeAgentInfo $dir
            Assert-Equal "${label}: ведущий сеанс" $(if ($info.Primary) { Get-ItemId $info.Primary.Process } else { 0 }) $agent.want.primary
            Assert-Equal "${label}: сеансы" (@($info.Sessions | ForEach-Object { $_.Process.ProcessId }) -join ',') (@($agent.want.sessions) -join ',')
            Assert-Equal "${label}: канал" $info.ChannelAlive $agent.want.channel
            Assert-Equal "${label}: дубли" $info.Duplicates ([Math]::Max(0, @($agent.want.sessions).Count - 1))
            if ($info.Primary) { Assert-Equal "${label}: окно" $(if ($info.Primary.InLiver) { 'liver' } elseif ($info.InTab) { 'tab' } else { 'window' }) $agent.want.place }
        }
    }
    # Держатель отпустил замок, а файл остался: по нему никого не ищут.
    finally { $script:heldDirs = @{}; if (-not (Remove-TestTempDir $root)) { $failed++ } }
}

Write-Host ''
Write-Host ("Итого: {0} OK, {1} провалов" -f $passed, $failed) -ForegroundColor $(if ($failed) { 'Red' } else { 'Green' })
exit $(if ($failed) { 1 } else { 0 })
