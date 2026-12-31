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
# Таблица процессов агента: метка, сроки уборки, службы панели и лаунчеры (console-core\agent-owner.json).
function Get-AgentOwnerTable {
    if (-not $script:agentOwnerTable) { $script:agentOwnerTable = [IO.File]::ReadAllText((Join-Path $script:agentJobRepo 'console-core\agent-owner.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json }
    return $script:agentOwnerTable
}
# Сколько ждать занятый замок агента: предел уборки с запасом. Дольше его держит не уборка. То же у
# службы Node — LOCK_WAIT_MS в console-core\agent-reap.mjs.
function Get-AgentLockWaitSeconds {
    $table = Get-AgentOwnerTable
    return [int](([int]$table.cleanupLimitMs + [int]$table.cleanupMarginMs) / 1000)
}

# Сборка вида не удалась (политика, нет компилятора) — причина помнится: заново на каждого агента
# его не компилируют, это секунды работы.
$script:nativeTypeErrors = @{}

function Import-NativeType([string]$TypeName, [string]$File) {
    if ($TypeName -as [type]) { return }
    if ($script:nativeTypeErrors[$TypeName]) { throw $script:nativeTypeErrors[$TypeName] }
    try {
        $source = [IO.File]::ReadAllText((Join-Path $script:agentJobRepo "console-core\platform\$File"), [Text.Encoding]::UTF8)
        Add-Type -TypeDefinition $source -ErrorAction Stop
    }
    catch { $script:nativeTypeErrors[$TypeName] = $_.Exception.Message; throw }
}

function Import-AgentJobTypes {
    Import-NativeType 'LiverAgentJob' 'agent-job-win.cs'
    Import-NativeType 'LiverProcessSnapshot' 'process-snapshot-win.cs'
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

# Команда console-core\agent-reap.mjs: просьба и ответ — файлами. Процесс node один и не дольше
# $script:agentReapLimitSeconds: зависший снимается, и вызывающий идёт запасным путём. Пока он
# работает, зовётся $OnWait — пульс супервизора. Нет node, вышел срок, нет ответа, ошибка в
# ответе — исключение.
$script:agentReapScript = Join-Path $script:agentJobRepo 'console-core\agent-reap.mjs'
$script:agentReapLimitSeconds = [int]((Get-AgentOwnerTable).cleanupLimitMs / 1000)
function Invoke-AgentReapCli([string]$Command, $Request, [scriptblock]$OnWait = $null) {
    $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $node) { throw 'agent-reap: node not found' }
    $in = Join-Path ([IO.Path]::GetTempPath()) ("liver-reap-in-{0}.json" -f [guid]::NewGuid().ToString('N'))
    $out = Join-Path ([IO.Path]::GetTempPath()) ("liver-reap-out-{0}.json" -f [guid]::NewGuid().ToString('N'))
    $process = $null
    try {
        [IO.File]::WriteAllText($in, (ConvertTo-Json -InputObject $Request -Compress -Depth 6), (New-Object Text.UTF8Encoding $false))
        $start = New-Object Diagnostics.ProcessStartInfo $node.Source, ('"{0}" {1} --input "{2}" --json-out "{3}"' -f $script:agentReapScript, $Command, $in, $out)
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $process = [Diagnostics.Process]::Start($start)
        $deadline = [DateTime]::UtcNow.AddSeconds($script:agentReapLimitSeconds)
        while (-not $process.WaitForExit(100)) {
            if ([DateTime]::UtcNow -ge $deadline) {
                try { $process.Kill() } catch { }   # вышел сам в этот миг
                throw ('agent-reap: no answer in {0} s' -f $script:agentReapLimitSeconds)
            }
            if ($OnWait) { try { & $OnWait } catch { } }   # пульс вспомогателен: остановке не мешает
        }
        if (-not [IO.File]::Exists($out)) { throw ('agent-reap: no answer, exit code {0}' -f $process.ExitCode) }
        $result = [IO.File]::ReadAllText($out, [Text.Encoding]::UTF8) | ConvertFrom-Json
        if ($result.error) { throw [string]$result.error }
        return $result
    }
    finally {
        if ($process) { $process.Dispose() }
        foreach ($file in @($in, $out)) { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue }
    }
}

# Участники задания $Members, кроме $Self и его предков: просьба, отсрочка, принудительно. Щадит службы
# панели под агентом и других агентов, которых они запустили. Ответ — {killed, spared}; сбой — исключение.
function Invoke-AgentReap([int[]]$Members, [string]$Marker, [int]$Self) {
    Import-AgentJobTypes
    return (Invoke-AgentReapCli 'job' ([ordered]@{ marker = $Marker; members = @($Members); jobs = [LiverAgentJob]::NestedJobs($Members); snapshot = [LiverProcessSnapshot]::Take(); self = $Self }))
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

function Exit-AgentJob($Lock) {
    if (-not $Lock -or -not $Lock.PSObject.Properties['Job'] -or -not $Lock.Job) { return }
    $job = $Lock.Job
    $Lock.Job = $null
    try { Invoke-AgentJobReap $job ([string]$Lock.JobMarker) ([string]$Lock.JobLog) 'при выходе' }
    finally {
        try { [LiverAgentJob]::Release($job) } catch { }   # закрытие при выходе: не вышло — дескриптор закроет система
    }
}
