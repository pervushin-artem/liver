# Процессы агента на Windows: задание (Job Object) лаунчера и уборка оставшихся после выхода
# агента (docs/АРХИТЕКТУРА.md, «Процессы агента и их уборка»).
#
# Join-AgentJob — сразу после замка экземпляра: ставит метку LIVER_AGENT_ID (её наследуют все
# потомки) и вводит лаунчер в новое задание (console-core\platform\agent-job-win.cs). Не вышло
# (старая Windows, запрет политики) — агент работает как прежде, без задания; строка в журнал.
# Exit-AgentInstanceLock (panel\agent-instance.ps1) зовёт Exit-AgentJob до снятия замка:
# участники задания, кроме самого лаунчера, — в console-core\agent-reap.mjs job: он решает, кого
# убрать (службы панели под агентом — нет), вежливо, затем принудительно, и пишет кого.
# KILL_ON_JOB_CLOSE у задания нет (почему — в agent-job-win.cs): лаунчер, убитый, не дойдя сюда,
# оставляет процессы агента жить — их уборка тогда за следующей остановкой не делается.

$script:agentJobRepo = Split-Path $PSScriptRoot -Parent
$script:agentJobTypesLoaded = $false

function Import-AgentJobTypes {
    if ($script:agentJobTypesLoaded) { return }
    $sources = @('agent-job-win.cs', 'process-snapshot-win.cs') | ForEach-Object {
        [IO.File]::ReadAllText((Join-Path $script:agentJobRepo "console-core\platform\$_"), [Text.Encoding]::UTF8)
    }
    if (-not ('LiverAgentJob' -as [type])) { Add-Type -TypeDefinition $sources[0] -ErrorAction Stop }
    if (-not ('LiverProcessSnapshot' -as [type])) { Add-Type -TypeDefinition $sources[1] -ErrorAction Stop }
    $script:agentJobTypesLoaded = $true
}

# Ребёнок по снимку и правда ребёнок: запущен не раньше родителя. Время неизвестно — верим номеру.
function Test-ProcessBornUnder($Child, $Parent) {
    if (-not $Child -or -not $Parent -or -not $Child.CreationDate -or -not $Parent.CreationDate) { return $true }
    return ([datetime]$Child.CreationDate) -ge ([datetime]$Parent.CreationDate)
}

function Write-AgentJobLog([string]$Log, [string]$Text) {
    if ($Log) { "[$(Get-Date -Format s)] $Text" | Out-File -Encoding utf8 -Append $Log }
}

# Метка и задание агента. $Lock — объект Enter-AgentInstanceLock: задание едет в нём (поле Job),
# и Exit-AgentInstanceLock закрывает его на любом пути выхода.
function Join-AgentJob($Lock, [string]$Marker, [string]$Log = '') {
    $env:LIVER_AGENT_ID = $Marker
    if (-not $Lock -or -not $Lock.Acquired) { return }
    try {
        Import-AgentJobTypes
        $job = [LiverAgentJob]::Enter()
        $Lock | Add-Member -NotePropertyName Job -NotePropertyValue $job -Force
        $Lock | Add-Member -NotePropertyName JobMarker -NotePropertyValue $Marker -Force
        $Lock | Add-Member -NotePropertyName JobLog -NotePropertyValue $Log -Force
    }
    catch {
        Write-AgentJobLog $Log "задание Windows не создано, процессы агента — без него: $($_.Exception.Message)"
    }
}

# Участники задания $Members, кроме $Self и его предков, — в console-core\agent-reap.mjs job: он
# щадит службы панели под агентом и других агентов, которых они запустили. Ответ — {killed, spared}; сбой — исключение. -Now — без
# вежливой просьбы и отсрочки, сразу принудительно.
function Invoke-AgentReap([int[]]$Members, [string]$Marker, [int]$Self, [switch]$Now) {
    Import-AgentJobTypes
    $in = Join-Path ([IO.Path]::GetTempPath()) ("liver-reap-in-{0}.json" -f [guid]::NewGuid().ToString('N'))
    $out = Join-Path ([IO.Path]::GetTempPath()) ("liver-reap-out-{0}.json" -f [guid]::NewGuid().ToString('N'))
    try {
        $request = [ordered]@{ marker = $Marker; members = @($Members); jobs = [LiverAgentJob]::NestedJobs($Members); snapshot = [LiverProcessSnapshot]::Take(); self = $Self }
        [IO.File]::WriteAllText($in, (ConvertTo-Json -InputObject $request -Compress -Depth 4), (New-Object Text.UTF8Encoding $false))
        $grace = @(); if ($Now) { $grace = @('--now') }
        $savedPreference = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try { $null = & node (Join-Path $script:agentJobRepo 'console-core\agent-reap.mjs') job --input $in --json-out $out @grace 2>$null }
        finally { $ErrorActionPreference = $savedPreference }
        if (-not [IO.File]::Exists($out)) { throw 'agent-reap: no answer' }
        $result = [IO.File]::ReadAllText($out, [Text.Encoding]::UTF8) | ConvertFrom-Json
        if ($result.error) { throw [string]$result.error }
        return $result
    }
    finally { foreach ($file in @($in, $out)) { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue } }
}

# Участники задания, кроме самого лаунчера, — Invoke-AgentReap; кого убрал — в журнал.
function Invoke-AgentJobReap($Job, [string]$Marker, [string]$Log, [string]$When) {
    try {
        $members = @([LiverAgentJob]::Members($Job) | Where-Object { $_ -ne $PID })
        if ($members.Count -eq 0) { return }
        $result = Invoke-AgentReap $members $Marker $PID
        if (@($result.killed).Count -gt 0) {
            $names = @($result.killed | ForEach-Object { '{0}{1} {2}' -f $_.pid, $(if ($_.forced) { '!' } else { '' }), $_.command }) -join '; '
            Write-AgentJobLog $Log "убраны оставшиеся процессы агента ($When): $names"
        }
    }
    catch { Write-AgentJobLog $Log "уборка процессов агента не удалась: $($_.Exception.Message)" }
}

# Остановка агента супервизором по заданию его лаунчера: снимаются ровно участники задания (кроме
# служб панели под агентом и самого вызывающего), потом лаунчер. $true — снято по заданию; $false —
# задания у лаунчера нет (старая Windows, запрет политики, лаунчер вышел): решает вызывающий.
# Сбой уборки — исключение.
function Stop-AgentJob([int]$RootProcessId) {
    Import-AgentJobTypes
    $members = [LiverAgentJob]::MembersOf($RootProcessId)
    if ($null -eq $members) { return $false }
    $others = @($members | Where-Object { $_ -ne $RootProcessId -and $_ -ne $PID })
    if ($others.Count -gt 0) { $null = Invoke-AgentReap $others '' $RootProcessId -Now }
    Stop-Process -Id $RootProcessId -Force -ErrorAction SilentlyContinue
    return $true
}

function Exit-AgentJob($Lock) {
    if (-not $Lock -or -not $Lock.PSObject.Properties['Job'] -or -not $Lock.Job) { return }
    $job = $Lock.Job
    $Lock.Job = $null
    try { Invoke-AgentJobReap $job ([string]$Lock.JobMarker) ([string]$Lock.JobLog) 'при выходе' }
    finally {
        try { [LiverAgentJob]::Release($job) } catch { }   # закрытие при выходе: не вышло — дескриптор закроет система
    }
}
