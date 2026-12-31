# Остановка нескольких агентов за ограниченное время — «Остановить всех» и quit agents
# («Остановить → Всё», остановка перед переездом и удалением).
#
# Почему не по одному с ожиданием (так было до 27.12.2026). Супервизор исполняет команду
# внутри своего единственного цикла: пока она идёт, он не пишет пульс и не отвечает никому.
# Агент Codex посреди хода получает просьбу прервать ход и ждётся до 25 секунд; по одному
# это 25 секунд НА КАЖДОГО занятого, а ответ на команду писался только после последнего.
# Переезд ждал ответа 180 секунд, не дождался и откатился; за это время снимок устарел,
# страница сказала «служба не работает», а окно Liver начало поднимать новые супервизоры.
#
# Теперь в четыре шага, с общим пределом:
#   1. каждому живому — просьба остановиться сразу: Codex получает stop.request (прервать ход,
#      сохранить историю) — без ожидания; Claude и секретари снимаются все одним вызовом
#      (Stop-AgentTrees);
#   2. одно общее ожидание агентов Codex, не больше GraceSeconds на всех; не вышедшие —
#      тоже одним вызовом;
#   3. проверка, что процессы каждого действительно завершились (VerifySeconds);
#   4. замок экземпляра каждого свободен (LockSeconds): занятый — агент ещё работает или его
#      лаунчер не вышел, и остановленным агент не считается.
# Итог — кто остановлен и кто нет с причиной: из него супервизор пишет ответ на команду.
# OnProgress вызывается на каждом шаге и в ожидании (сделано, всего, кого ждём): по нему
# супервизор пишет пульс, чтобы служба не выглядела зависшей.
#
# Процесс каждого агента берётся один раз, в начале, объектом [Diagnostics.Process] с
# открытым дескриптором: пока дескриптор открыт, Windows не отдаёт его номер другой
# программе, и «вышел ли» (HasExited) и «снять» относятся к тому самому процессу, а не к
# чужому, получившему освободившийся номер. Дескриптор не открылся (чужой процесс с
# повышенными правами) — тот ли это процесс, решает время его запуска.
#
# Кого снимать. Процессы агента известны по заданию Windows его лаунчера: участник задания —
# процесс агента по принадлежности, чужая программа в нём быть не может. Процесс агента и его
# живое дерево снимаются сразу; остальные участники — программы, чья запускалка вышла (среди них
# редактор или браузер, открытые владельцу), — получают просьбу закрыться и отсрочку, одну на всех
# агентов. Лаунчер не снимается: увидев выход агента, он отпускает замок и выходит, а вкладка
# закрывается штатно. Решает и снимает node console-core\agent-reap.mjs groups — тем же правилом, что
# у службы Node (killAgent в console-core/platform/agent-stop.mjs): один снимок и один процесс node
# на всю остановку. Его нет, он завис или ответил ошибкой — то же по тому же снимку делает
# Stop-AgentGroupsHere.
# Задания нет (старая Windows, запрет политики) — группа агента это его дерево по снимку со временем
# запуска, никогда taskkill /T. На Windows номер
# родителя у сироты не меняется: программа, запущенная через выходящую сразу запускалку
# (Discord, Slack, Teams — Update.exe --processStart), навсегда помнит номер умершей
# запускалки. Когда этот номер достаётся процессу в дереве агента, taskkill /T и обход по
# одному ParentProcessId считают чужую программу его ребёнком и снимают её (так 30.12.2026
# пауза агентов закрыла Discord). Ребёнок, запущенный раньше своего «родителя», — сирота
# с чужим номером родителя: его не трогаем (Test-ProcessBornUnder в panel/agent-job.ps1; то же правило — bornUnder
# в console-core/platform/processes.mjs).
# Снимок — без WMI (Toolhelp): миллисекунды, и зависший WMI остановке не мешает; не вышел он — снимок WMI
# супервизора. Не вышло и это — снимается только корень, и агент не засчитывается остановленным, даже
# если корень вышел: его дети могли остаться писать в папку, которую переезд собирается переносить.

# Снимок процессов без WMI — Toolhelp (тот же код, что у помощника службы и уборки задания): Text —
# как есть, для agent-reap.mjs, ById — номер → {ProcessId, ParentProcessId, CreationDate, Name,
# CommandLine}. Сбой — исключение.
function Get-ProcessSnapshotWithoutWmi {
    Import-NativeType 'LiverProcessSnapshot' 'process-snapshot-win.cs'
    $text = [LiverProcessSnapshot]::Take()
    $byId = @{}
    foreach ($line in ($text -split "`n")) {
        $cells = $line.Split("`t")
        if ($cells.Count -lt 3 -or $cells[0] -notmatch '^\d+$') { continue }
        $created = $null
        if ($cells[2] -match '^\d+$') { $created = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$cells[2]).LocalDateTime }
        $byId[[int]$cells[0]] = [pscustomobject]@{ ProcessId = [int]$cells[0]; ParentProcessId = [int]$cells[1]; CreationDate = $created; Name = [string]$cells[4]; CommandLine = [string]$cells[5] }
    }
    if ($byId.Count -eq 0) { throw 'Toolhelp: empty' }
    return [pscustomobject]@{ Text = $text; ById = $byId }
}

# Потомки корня по снимку (без корня), только настоящие — Test-ProcessBornUnder.
function Get-ProcessTreeDescendants($ById, [int]$RootProcessId) {
    $byParent = @{}
    foreach ($process in $ById.Values) {
        $parentId = [int]$process.ParentProcessId
        if ($parentId -eq [int]$process.ProcessId) { continue }
        if (-not $byParent.ContainsKey($parentId)) { $byParent[$parentId] = New-Object System.Collections.ArrayList }
        [void]$byParent[$parentId].Add($process)
    }
    $seen = @{ $RootProcessId = $true }
    $found = New-Object System.Collections.ArrayList
    $frontier = @($RootProcessId)
    while ($frontier.Count -gt 0) {
        $next = @()
        foreach ($parentId in $frontier) {
            if (-not $byParent.ContainsKey($parentId)) { continue }
            foreach ($child in $byParent[$parentId]) {
                $childId = [int]$child.ProcessId
                if ($seen.ContainsKey($childId) -or -not (Test-ProcessBornUnder $child $ById[$parentId])) { continue }
                $seen[$childId] = $true
                [void]$found.Add($childId)
                $next += $childId
            }
        }
        $frontier = $next
    }
    return @($found)
}

function New-AgentTreeUnconfirmedError([int]$RootProcessId, [string]$Reason) {
    return (New-Object System.InvalidOperationException (Get-PanelText 'ps.quit.tree_unconfirmed' @{ pid = $RootProcessId; reason = $Reason }))
}

# Лаунчер, в чьём задании работает процесс агента, и участники этого задания: сам процесс (строка
# называет лаунчер) или его прямой родитель. Выше не ищем: там уже могло бы быть задание другого
# агента, поднявшего панель из своей сессии. Время запуска не сверяется: участие в задании само
# доказывает, чей процесс, — и тогда, когда часы переводили назад. Задания нет — $null.
function Get-AgentJobOwner([int]$ProcessId, $ById) {
    $members = [LiverAgentJob]::MembersOf($ProcessId)
    if ($null -ne $members) { return [pscustomobject]@{ Launcher = $ProcessId; Members = $members } }
    $process = $ById[$ProcessId]
    if (-not $process -or -not $ById[[int]$process.ParentProcessId]) { return $null }
    $launcher = [int]$process.ParentProcessId
    $members = [LiverAgentJob]::MembersOf($launcher)
    if ($null -eq $members -or $members -notcontains $ProcessId) { return $null }
    return [pscustomobject]@{ Launcher = $launcher; Members = $members }
}

# Группа агента для остановки (stopGroups в console-core\agent-reap.mjs): по заданию лаунчера, без
# задания — дерево по снимку. Задания Windows недоступны — в журнал, один раз на вид сбоя.
function New-AgentStopGroup([int]$RootProcessId, [string]$Marker, $ById) {
    try {
        Import-AgentJobTypes
        $owner = Get-AgentJobOwner $RootProcessId $ById
        $jobs = $(if ($owner) { [LiverAgentJob]::NestedJobs($owner.Members) } else { '' })
        Clear-SupervisorProblem 'agent-job'
        if ($owner) { return [pscustomobject]@{ root = $RootProcessId; launcher = $owner.Launcher; members = @($owner.Members); jobs = $jobs; marker = $Marker } }
    }
    catch { [void](Write-SupervisorProblem 'agent-job' 'ps.log.agent_job_unavailable' @{ error = $_.Exception.Message }) }
    return [pscustomobject]@{ root = $RootProcessId; launcher = $RootProcessId; members = @(@($RootProcessId) + @(Get-ProcessTreeDescendants $ById $RootProcessId)); jobs = ''; marker = $Marker }
}

# Остановка агентов всех разом. $Targets — {Root — процесс агента, Marker — его метка для записи
# убранных}; $OnWait зовётся, пока идёт остановка. Ответ — таблица «корень → ошибка» тех, чьё
# снятие не подтверждено. Сам супервизор ($PID) не снимается никогда.
function Stop-AgentTrees([object[]]$Targets, [scriptblock]$OnWait = $null) {
    $failures = @{}
    if (@($Targets).Count -eq 0) { return $failures }
    $reason = ''
    try { $snapshot = Get-ProcessSnapshotWithoutWmi }
    catch {
        $reason = $_.Exception.Message
        $snapshot = [pscustomobject]@{ Text = ''; ById = (Get-ProcessSnapshot).ById }
    }
    $groups = @()
    foreach ($target in $Targets) {
        $root = [int]$target.Root
        if ($root -eq $PID -or $groups.root -contains $root) { continue }
        if ($snapshot.ById[$root]) { $groups += New-AgentStopGroup $root ([string]$target.Marker) $snapshot.ById; continue }
        $process = Get-Process -Id $root -ErrorAction SilentlyContinue
        if (-not $process -or $process.HasExited) { continue }
        # Снимков нет: детей не узнать — снимаем только корень.
        Stop-Process -Id $root -Force -ErrorAction SilentlyContinue
        $failures[$root] = New-AgentTreeUnconfirmedError $root $(if ($reason) { $reason } else { 'not in the process snapshot' })
    }
    if ($groups.Count -eq 0) { return $failures }
    if ($snapshot.Text) {
        try {
            $null = Invoke-AgentReapCli 'groups' ([ordered]@{ keep = @($PID); groups = @($groups); snapshot = $snapshot.Text }) $OnWait
            Clear-SupervisorProblem 'agent-reap'
            return $failures
        }
        catch { [void](Write-SupervisorProblem 'agent-reap' 'ps.log.agent_reap_failed' @{ error = $_.Exception.Message }) }
    }
    Stop-AgentGroupsHere $groups $snapshot.ById $OnWait
    return $failures
}

# Служба панели, лаунчер агента или окно Windows Terminal — по спискам console-core\agent-owner.json, как
# isPanelProcess и isAgentLauncher в console-core/reap-targets.mjs.
function Get-AgentOwnerTable {
    if (-not $script:agentOwnerTable) { $script:agentOwnerTable = [IO.File]::ReadAllText((Join-Path $script:agentJobRepo 'console-core\agent-owner.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json }
    return $script:agentOwnerTable
}
function Test-PanelOwnProcess($Process) {
    $command = [string]$Process.CommandLine
    if (-not $command) { return $false }
    $kind = $(if ($Process.Name -match '^(?:powershell|pwsh)\.exe$') { 'powershell' } elseif ($Process.Name -match '^(?:node|electron|liver)\b') { 'node' } else { '' })
    $launch = $(if ($kind) { Get-LaunchedScript $command $kind })
    $parts = @{
        program = $(if ($command -match $script:programWord) { $Matches[0].Trim().Trim('"') } else { '' })
        script  = $(if ($launch) { $launch.Script } else { '' })
        first   = $(if ($launch -and $launch.Rest -match '^\s+("[^"]*"|[^\s"]+)') { $Matches[1].Trim('"') } else { '' })
    }
    $table = Get-AgentOwnerTable
    foreach ($sample in @($table.panelProcesses) + @($table.agentLaunchers)) {
        $other = @($sample.PSObject.Properties | Where-Object { $parts[$_.Name].Replace('\', '/') -notmatch ('(?:^|/)(?:{0})$' -f $_.Value) })
        if ($other.Count -eq 0) { return $true }
    }
    return $false
}

# То же, что stopGroups в console-core\agent-reap.mjs, когда node нет или он завис: процесс агента и его
# живое дерево — сразу, остальным участникам — просьба закрыть окно и одна отсрочка на всех, затем
# принудительно. Супервизор, службы панели, лаунчеры других агентов и всё под ними живут. Записи
# убранных для сообщения после паузы здесь нет: её ведёт node.
function Stop-AgentGroupsHere([object[]]$Groups, $ById, [scriptblock]$OnWait = $null) {
    # Зависший node мог успеть снять часть, а их номера — достаться другим: сверяется время запуска.
    $fresh = $ById
    try { $fresh = (Get-ProcessSnapshotWithoutWmi).ById } catch { }   # Toolhelp отказал: снимок тот же
    $now = @(); $ask = @{}
    foreach ($group in $Groups) {
        $spared = @{ $PID = $true }
        $spared[[int]$group.launcher] = $true   # не литералом: лаунчером бывает и сам супервизор
        foreach ($line in ([string]$group.jobs -split "`r?`n")) {
            if ($line -notmatch '^NESTED (\d+)') { continue }
            $owner = $ById[[int]$Matches[1]]
            if ($owner -and ($owner.Name -match '^(?:powershell|pwsh)\.exe$' -or (Test-PanelOwnProcess $owner))) { foreach ($id in $line.Substring(7).Trim().Split(' ')) { $spared[[int]$id] = $true } }
        }
        $tree = @{}
        foreach ($id in @(Get-ProcessTreeDescendants $ById ([int]$group.root))) { $tree[[int]$id] = $true }
        if ([int]$group.root -ne $PID) { $now = @([int]$group.root) + $now }   # корни — первыми: живой агент поднял бы снятое заново
        foreach ($id in @($group.members)) {
            $id = [int]$id
            if ($spared[$id] -or $id -eq [int]$group.root) { continue }
            $foreign = $false
            $step = $ById[$id]
            for ($depth = 0; $step -and $depth -lt 64; $depth++) {
                if ($depth -gt 0 -and [int]$step.ProcessId -eq [int]$group.launcher) { break }
                if ((Test-PanelOwnProcess $step)) { $foreign = $true; break }
                $parent = $ById[[int]$step.ParentProcessId]
                $step = $(if ($parent -and $parent -ne $step -and (Test-ProcessBornUnder $step $parent)) { $parent })
            }
            if ($foreign) { continue }
            if ($tree[$id]) { $now += $id } else { $ask[$id] = $true }
        }
    }
    $same = { param($id) $fresh[$id] -and $ById[$id] -and $fresh[$id].CreationDate -eq $ById[$id].CreationDate }
    foreach ($id in $now) { if (& $same $id) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue } }

    $handles = @($ask.Keys | Where-Object { & $same $_ } | ForEach-Object { Get-AgentProcessHandle $_ } | Where-Object { $_ })
    $asked = @($handles | Where-Object { try { $_.Process.CloseMainWindow() } catch { $false } })
    $deadline = [DateTime]::UtcNow.AddMilliseconds([int](Get-AgentOwnerTable).graceMs)
    while ([DateTime]::UtcNow -lt $deadline -and @($asked | Where-Object { -not (Test-AgentProcessGone $_) }).Count -gt 0) {
        if ($OnWait) { try { & $OnWait } catch { } }   # пульс вспомогателен: остановке не мешает
        Start-Sleep -Milliseconds 100
    }
    foreach ($handle in $handles) {
        if (-not (Test-AgentProcessGone $handle)) { Stop-Process -Id $handle.Id -Force -ErrorAction SilentlyContinue }
        $handle.Process.Dispose()
    }
}

function Get-AgentProcessHandle([int]$ProcessId) {
    if ($ProcessId -le 0) { return $null }
    $process = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if (-not $process) { return $null }
    $started = $null
    try { $started = $process.StartTime } catch { }
    $held = $false
    try { $null = $process.Handle; $held = $true } catch { }
    return [pscustomobject]@{ Id = $ProcessId; Process = $process; StartTime = $started; Held = $held }
}

# Вышел ли процесс агента, взятый Get-AgentProcessHandle (или номер — для прежних вызовов).
function Test-AgentProcessGone($Handle) {
    if ($null -eq $Handle) { return $true }
    if ($Handle -is [int]) {
        if ($Handle -le 0) { return $true }
        return (-not (Get-Process -Id $Handle -ErrorAction SilentlyContinue))
    }
    if ($Handle.Held) {
        try { return [bool]$Handle.Process.HasExited } catch { }
    }
    $now = Get-Process -Id $Handle.Id -ErrorAction SilentlyContinue
    if (-not $now) { return $true }
    if ($null -eq $Handle.StartTime) { return $false }
    try { return ($now.StartTime -ne $Handle.StartTime) } catch { return $false }
}

# Метка агента строки — та же, что ставит его лаунчер (Join-AgentJob); каталога нет — ''.
function Get-RowMarker($Row) {
    if (-not $Row.Dir) { return '' }
    $id = Split-Path ([string]$Row.Dir) -Leaf
    return $(if ($Row.Kind -eq 'secretary') { "secretary:$id" } else { $id })
}

# Корни остановки агента: все его сессии (дубль держал бы токен), а не видно ни одной — лаунчер,
# который держит замок.
function Get-RowStopTargets($Row) {
    $ids = @(@($Row.ProcessIds) + @($Row.ProcessId) | Where-Object { $_ -gt 0 } | Select-Object -Unique)
    if ($ids.Count -eq 0) { $ids = @($Row.LockHolderId | Where-Object { $_ -gt 0 }) }
    $marker = Get-RowMarker $Row
    return @($ids | ForEach-Object { [pscustomobject]@{ Root = [int]$_; Marker = $marker } })
}

function Stop-AgentRowsBounded([object[]]$Rows, [int]$GraceSeconds = 25, [int]$VerifySeconds = 5, [int]$LockSeconds = 15, [scriptblock]$OnProgress = $null) {
    $entries = @()
    $report = {
        if (-not $OnProgress) { return }
        $done = @($entries | Where-Object { $_.Gone }).Count
        $waiting = @($entries | Where-Object { -not $_.Gone -and -not $_.Error } | ForEach-Object { $_.Name })
        try { & $OnProgress $done $Rows.Count $waiting } catch { }   # пульс — вспомогательный, его сбой не мешает остановке
    }
    $isGone = { param($entry) @($entry.Handles | Where-Object { -not (Test-AgentProcessGone $_) }).Count -eq 0 }
    # Снять процессы этих агентов — одним вызовом; не подтверждённое снятие — отказ агента.
    $stopTrees = {
        param($some)
        $failures = Stop-AgentTrees @($some | ForEach-Object { Get-RowStopTargets $_.Row }) $report
        foreach ($entry in $some) {
            foreach ($target in @(Get-RowStopTargets $entry.Row)) {
                if ($failures[$target.Root]) { $entry.Error = $failures[$target.Root].Message; $entry.Unconfirmed = $true }
            }
        }
    }
    # Подождать, пока у всех $some не станет верно $check; ход виден раз в секунду.
    $waitFor = {
        param($some, [int]$seconds, [scriptblock]$check)
        $deadline = (Get-Date).AddSeconds($seconds)
        $lastReport = Get-Date
        while ($true) {
            $left = @($some | Where-Object { -not (& $check $_) })
            if ($left.Count -eq 0 -or (Get-Date) -ge $deadline) { return }
            Start-Sleep -Milliseconds 200
            if (((Get-Date) - $lastReport).TotalSeconds -ge 1) { & $report; $lastReport = Get-Date }
        }
    }
    $updateGone = { param($entry) if (-not $entry.Gone) { $entry.Gone = (& $isGone $entry) }; $entry.Gone }
    try {
        foreach ($row in @($Rows)) {
            $targets = @(Get-RowStopTargets $row)
            $entry = [pscustomobject]@{
                Row = $row; Name = [string]$row.Бот; Pid = $(if ($targets.Count) { $targets[0].Root } else { 0 })
                Handles = @($targets | ForEach-Object { Get-AgentProcessHandle $_.Root } | Where-Object { $_ }); Asked = ''; Gone = $false; Error = ''; Unconfirmed = $false
            }
            try {
                Set-SecretaryOperatorIntent $row $true
                $entry.Asked = [string](Stop-AgentFromRow $row -NoWait)
            }
            catch { $entry.Error = $_.Exception.Message; $entry.Unconfirmed = $true }
            $entries += $entry
        }
        & $report
        & $stopTrees @($entries | Where-Object { $_.Asked -eq 'tree' })

        # Общее ожидание тех, кого попросили прервать ход (Codex); не вышедшие — снятием, одним на всех.
        # Вышедший за это время не снимается: его номер мог достаться другой программе.
        $pending = @($entries | Where-Object { $_.Asked -eq 'pending' })
        & $waitFor $pending $GraceSeconds $updateGone
        $late = @($pending | Where-Object { -not $_.Gone })
        foreach ($entry in $late) {
            try { $null = Stop-AgentFromRow $entry.Row -Kill -NoWait } catch { $entry.Error = $_.Exception.Message; $entry.Unconfirmed = $true }
        }
        & $stopTrees $late

        # Проверка: процессы каждого должны завершиться. Не подтверждённое снятие дерева
        # остаётся отказом: вышедший корень не значит, что вышли его дети.
        $sure = @($entries | Where-Object { -not $_.Unconfirmed })
        foreach ($entry in @($entries | Where-Object { $_.Unconfirmed })) { $entry.Gone = $false }
        & $waitFor $sure $VerifySeconds $updateGone
        # Замок отпускает лаунчер, увидев выход агента; занятый — агент (или кто-то на его месте) ещё работает.
        $locked = { param($entry) [bool]($entry.Row.Dir -and (Test-AgentInstanceLockHeld ([string]$entry.Row.Dir))) }
        $closing = @($sure | Where-Object { $_.Gone -and $_.Row.Dir })
        & $waitFor $closing $LockSeconds { param($entry) -not (& $locked $entry) }
        foreach ($entry in @($closing | Where-Object { & $locked $_ })) {
            $holder = Read-AgentInstanceHolder ([string]$entry.Row.Dir)
            $entry.Gone = $false
            $entry.Error = Get-PanelText 'ps.quit.lock_held' @{ pid = $(if ($holder) { $holder.pid } else { '?' }) }
        }
        & $report
    }
    finally {
        # Следующий проход статуса видит процессы заново.
        $script:processSnapshot = $null
        foreach ($handle in @($entries | ForEach-Object { $_.Handles })) { try { $handle.Process.Dispose() } catch { } }
    }

    $failed = @($entries | Where-Object { -not $_.Gone } | ForEach-Object {
        $reason = $(if ($_.Error) { $_.Error } else { Get-PanelText 'ps.quit.not_exited' @{ pid = $_.Pid } })
        [pscustomobject]@{ Name = $_.Name; Reason = $reason }
    })
    return [pscustomobject]@{
        Stopped = @($entries | Where-Object { $_.Gone } | ForEach-Object { $_.Name })
        Failed  = $failed
    }
}

# Текст ответа: кто остановлен, кто нет и почему.
function Format-StopRowsResult($Result) {
    $stopped = @($Result.Stopped)
    $failed = @($Result.Failed)
    if ($failed.Count -eq 0) { return (Get-PanelText 'ps.action.stop_all_done' @{ count = $stopped.Count }) }
    $none = Get-PanelText 'ps.quit.nobody'
    return (Get-PanelText 'ps.action.stop_all_partial' @{
        stopped = $(if ($stopped.Count) { $stopped -join ', ' } else { $none })
        failed  = (@($failed | ForEach-Object { '{0} ({1})' -f $_.Name, $_.Reason }) -join '; ')
    })
}
