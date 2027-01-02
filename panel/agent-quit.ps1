# Остановка нескольких агентов за ограниченное время — «Остановить всех» и quit agents
# («Остановить → Всё», остановка перед переездом и удалением).
#
# Почему не по одному с ожиданием : супервизор исполняет команду
# внутри своего единственного цикла: пока она идёт, он не пишет пульс и не отвечает никому.
# Агент Codex посреди хода получает просьбу прервать ход и ждётся до 25 секунд; по одному
# это 25 секунд НА КАЖДОГО занятого, а ответ на команду — только после последнего.
# Переезд ждёт ответа 180 секунд, не дождётся — откатится; за это время снимок устареет,
# страница скажет «служба не работает», а окно Liver начнёт поднимать новые супервизоры.
#
# Поэтому в четыре шага, с общим пределом:
#   1. каждому живому — просьба остановиться сразу: Codex получает stop.request (прервать ход,
#      сохранить историю) — без ожидания; Claude и секретари снимаются все одним вызовом
#      (Stop-AgentTrees);
#   2. одно общее ожидание агентов Codex, не больше GraceSeconds на всех; не вышедшие —
#      тоже одним вызовом;
#   3. проверка, что процессы каждого действительно завершились (VerifySeconds);
#   4. замок экземпляра каждого свободен (LockSeconds — предел уборки лаунчера с запасом): лаунчер,
#      чья уборка зависла, снимается сам (Stop-StuckLaunchers); занятый и после этого — агент ещё
#      работает, и остановленным не считается.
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
# одному ParentProcessId считают чужую программу его ребёнком и снимают её (пауза
# агентов закрыла бы Discord). Ребёнок, запущенный раньше своего «родителя», — сирота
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
# задания — дерево по снимку. handle — открытое задание (закрывает Stop-AgentTrees): по нему участников
# спрашивают снова, даже если лаунчер снят. Задания Windows недоступны — в журнал, один раз на вид сбоя.
function New-AgentStopGroup([int]$RootProcessId, [string]$Marker, $ById) {
    try {
        Import-AgentJobTypes
        $owner = Get-AgentJobOwner $RootProcessId $ById
        $jobs = $(if ($owner) { [LiverAgentJob]::NestedJobs($owner.Members) } else { '' })
        Clear-SupervisorProblem 'agent-job'
        if ($owner) { return [pscustomobject]@{ root = $RootProcessId; launcher = $owner.Launcher; members = @($owner.Members); jobs = $jobs; marker = $Marker; handle = [LiverAgentJob]::Open($owner.Launcher) } }
    }
    catch { [void](Write-SupervisorProblem 'agent-job' 'ps.log.agent_job_unavailable' @{ error = $_.Exception.Message }) }
    return [pscustomobject]@{ root = $RootProcessId; launcher = $RootProcessId; members = @(@($RootProcessId) + @(Get-ProcessTreeDescendants $ById $RootProcessId)); jobs = ''; marker = $Marker; handle = [IntPtr]::Zero }
}

# Кто вошёл в задание между снимком и снятием: участники, которых в снимке $ById не было, — новой группой
# без корня (агент уже снят). $Fresh — новый снимок. Не они — помощник самого лаунчера: увидев выход агента,
# тот запускает свою уборку (Invoke-AgentReapCli). Никого — $null. То же у службы Node — lateMembers в
# console-core/platform/agent-stop.mjs.
function Get-LateStopGroup($Group, $ById, $Fresh) {
    $members = @([LiverAgentJob]::Members($Group.handle))
    $helpers = @{}
    if ([int]$Group.launcher -ne [int]$Group.root) {
        foreach ($child in @($Fresh.Values | Where-Object { [int]$_.ParentProcessId -eq [int]$Group.launcher -and [int]$_.ProcessId -ne [int]$Group.root })) {
            foreach ($id in @([int]$child.ProcessId) + @(Get-ProcessTreeDescendants $Fresh ([int]$child.ProcessId))) { $helpers[[int]$id] = $true }
        }
    }
    $late = @($members | Where-Object { -not $ById[[int]$_] -and $Fresh[[int]$_] -and -not $helpers[[int]$_] })
    if ($late.Count -eq 0) { return $null }
    return [pscustomobject]@{ root = 0; launcher = $Group.launcher; members = $late; jobs = [LiverAgentJob]::NestedJobs($members); marker = $Group.marker; handle = $Group.handle }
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
    $handles = @($groups | ForEach-Object { $_.handle } | Where-Object { $_ -ne [IntPtr]::Zero })
    try {
        for ($round = 0; $groups.Count -gt 0 -and $round -lt $script:stopRounds; $round++) {
            Stop-AgentGroups $groups $snapshot $OnWait
            $groups = @($groups | Where-Object { $_.handle -ne [IntPtr]::Zero })
            try {
                # Снимок — только если спросить есть кого: в задании появился кто-то, кого прежний не знал.
                if (@($groups | Where-Object { @([LiverAgentJob]::Members($_.handle) | Where-Object { -not $snapshot.ById[[int]$_] }).Count -gt 0 }).Count -eq 0) { break }
                $fresh = Get-ProcessSnapshotWithoutWmi
                $groups = @($groups | ForEach-Object { Get-LateStopGroup $_ $snapshot.ById $fresh.ById } | Where-Object { $_ })
                $snapshot = $fresh
            }
            catch { [void](Write-SupervisorProblem 'agent-late' 'ps.log.agent_job_unavailable' @{ error = $_.Exception.Message }); break }   # известные сняты, поздних уберёт лаунчер при выходе
        }
    }
    finally { foreach ($handle in $handles) { [LiverAgentJob]::Release($handle) } }
    return $failures
}

# Сколько раз спросить участников задания: снимаемый мог успеть запустить ещё.
$script:stopRounds = 3

# Один круг остановки: node, а не вышло — здесь же, по тому же снимку.
function Stop-AgentGroups([object[]]$Groups, $Snapshot, [scriptblock]$OnWait) {
    if ($Snapshot.Text) {
        try {
            $request = @($Groups | Select-Object root, launcher, members, jobs, marker)
            $null = Invoke-AgentReapCli 'groups' ([ordered]@{ keep = @($PID); groups = $request; snapshot = $Snapshot.Text }) $OnWait
            Clear-SupervisorProblem 'agent-reap'
            return
        }
        catch { [void](Write-SupervisorProblem 'agent-reap' 'ps.log.agent_reap_failed' @{ error = $_.Exception.Message }) }
    }
    Stop-AgentGroupsHere $Groups $Snapshot.ById $OnWait
}

# Жив ли под лаунчером агент: сессия Claude, роутер чатов или мост — и через cmd.exe или обёртку. Прямые дети
# берутся без сверки времени, как в Get-HeldAgentProcesses: часы могли перевести назад.
function Test-AgentUnderLauncher($ById, [int]$LauncherId) {
    foreach ($child in @($ById.Values | Where-Object { [int]$_.ParentProcessId -eq $LauncherId -and [int]$_.ProcessId -ne $LauncherId })) {
        foreach ($id in @([int]$child.ProcessId) + @(Get-ProcessTreeDescendants $ById ([int]$child.ProcessId))) {
            $process = $ById[[int]$id]
            if ($process -and ((Test-ClaudeSessionProcess $process) -or (Test-BridgeProcess $process))) { return $true }
        }
    }
    return $false
}

# Лаунчеры панели, чья уборка зависла (LockStuck строки, Get-AgentLockState): агент вышел, а замок не
# отпущен. Снимаются со всем, что под ними, после чего агента поднимают как обычно — «Запустить», сон,
# таймеры, расписание. Строка и снимок супервизора могли устареть (сбой WMI оставляет прежний снимок, где
# агента ещё нет), поэтому держатель и всё под ним узнаются заново, снимком без WMI: жив агент — лаунчер
# здоров, отсчёт заново; снимок не вышел — не снимается никто. Возвращает число снятых; не вышло — в журнал,
# следующая попытка — через тот же срок.
function Stop-StuckLaunchers([object[]]$Rows, [scriptblock]$OnWait = $null) {
    $stuck = @($Rows | Where-Object { $_.LockStuck })
    if ($stuck.Count -eq 0) { return 0 }
    $script:processSnapshot = $null
    $targets = @(foreach ($row in $stuck) {
        $lock = Get-AgentLockState ([string]$row.Dir)
        if ($lock.Stuck) { [pscustomobject]@{ Root = $lock.HolderId; Marker = (Get-RowMarker $row); Row = $row } }
    })
    if ($targets.Count -eq 0) { return 0 }
    try { $fresh = (Get-ProcessSnapshotWithoutWmi).ById; Clear-SupervisorProblem 'launcher-check' }
    catch { [void](Write-SupervisorProblem 'launcher-check' 'ps.log.launcher_unchecked' @{ error = $_.Exception.Message }); return 0 }
    $targets = @(foreach ($target in $targets) {
        $dir = [string]$target.Row.Dir
        $holder = Get-AgentHolderProcess $fresh $dir
        if ($holder -and [int]$holder.ProcessId -eq [int]$target.Root -and -not (Test-AgentUnderLauncher $fresh ([int]$target.Root))) { $target; continue }
        $script:lockHeldSince[$dir] = Get-Date
        $target.Row.LockStuck = $false
    })
    if ($targets.Count -eq 0) { return 0 }
    $failures = Stop-AgentTrees $targets $OnWait
    $held = { param($target) Test-AgentInstanceLockHeld ([string]$target.Row.Dir) }
    $deadline = (Get-Date).AddSeconds(5)
    while (@($targets | Where-Object { & $held $_ }).Count -gt 0 -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
    $freed = 0
    foreach ($target in $targets) {
        $dir = [string]$target.Row.Dir
        if (& $held $target) {
            $script:lockHeldSince[$dir] = Get-Date
            $reason = $(if ($failures[$target.Root]) { $failures[$target.Root].Message } else { Get-PanelText 'ps.quit.lock_held' @{ pid = $target.Root } -Lang 'ru' })
            Write-SupervisorLog (Get-PanelText 'ps.log.launcher_stuck_failed' @{ bot = $target.Row.Бот; pid = $target.Root; error = $reason } -Lang 'ru')
            continue
        }
        $freed++
        $script:lockHeldSince.Remove($dir)
        $target.Row.LockStuck = $false; $target.Row.LockHeld = $false; $target.Row.LockHolderId = 0
        Write-SupervisorLog (Get-PanelText 'ps.log.launcher_stuck' @{ bot = $target.Row.Бот; pid = $target.Root } -Lang 'ru')
    }
    $script:processSnapshot = $null
    return $freed
}

# Служба панели, лаунчер агента или окно Windows Terminal — по спискам console-core\agent-owner.json, как
# isPanelProcess и isAgentLauncher в console-core/reap-targets.mjs.
function Test-PanelOwnProcess($Process) {
    $table = Get-AgentOwnerTable
    return (Test-ProcessSample $Process (@($table.panelProcesses) + @($table.agentLaunchers)))
}
# Процесс — лаунчер агента, запущенный панелью (-File лаунчер): по agentLaunchers того же файла.
function Test-AgentLauncherProcess($Process) { return (Test-ProcessSample $Process @((Get-AgentOwnerTable).agentLaunchers)) }
function Test-ProcessSample($Process, [object[]]$Samples) {
    $command = [string]$Process.CommandLine
    if (-not $command) { return $false }
    $kind = $(if ($Process.Name -match '^(?:powershell|pwsh)\.exe$') { 'powershell' } elseif ($Process.Name -match '^(?:node|electron|liver)\b') { 'node' } else { '' })
    $launch = $(if ($kind) { Get-LaunchedScript $command $kind })
    $parts = @{
        program = $(if ($command -match $script:programWord) { $Matches[0].Trim().Trim('"') } else { '' })
        script  = $(if ($launch) { $launch.Script } else { '' })
        first   = $(if ($launch -and $launch.Rest -match '^\s+("[^"]*"|[^\s"]+)') { $Matches[1].Trim('"') } else { '' })
    }
    foreach ($sample in $Samples) {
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
        if ([int]$group.root -gt 0 -and [int]$group.root -ne $PID) { $now = @([int]$group.root) + $now }   # корни — первыми: живой агент поднял бы снятое заново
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

# Кого остановили, пока лаунчер ещё поднимался (ни процесса, ни замка — гасить нечего): ключ → { At — когда
# остановили; Until — до какого времени останавливать, если всё-таки встанет }. Новый запуск снимает
# (Start-AgentFromRow, Set-AgentOperatorIntent).
$script:lateStops = @{}
$lateLauncherSeconds = 10   # позже прежний запуск лаунчер уже не откроет

function Add-LateStop($Row) { $now = Get-Date; $script:lateStops[[string]$Row.Key] = @{ At = $now; Until = $now.AddMinutes(2) } }

# Лаунчер открыл человек, уже после остановки: его команду набрали в своём окне, или он появился позже, чем его открыл
# бы прежний запуск. Держателя замка не узнать — нет.
function Test-LauncherByHand($Row, [datetime]$StoppedAt) {
    $holder = Get-AgentHolderProcess (Get-ProcessSnapshot).ById ([string]$Row.Dir)
    if (-not $holder) { return $false }
    if (-not (Test-AgentLauncherProcess $holder)) { return $true }
    $created = Get-ProcessCreation $holder
    return [bool]($created -and ($created - $StoppedAt).TotalSeconds -gt $lateLauncherSeconds)
}

# Запуск отдан, но остановить ещё нечего: запомнить — остановит Stop-LateStarts. Зовётся до решения человека
# (Set-AgentOperatorIntent): оно снимает саму отметку о запуске.
function Stop-RisingAgent($Row) {
    if ((Test-RowOccupied $Row) -or -not (Test-AgentRising ([string]$Row.Dir))) { return $false }
    Add-LateStop $Row
    return $true
}

# Лаунчер, открытый до остановки, всё-таки встал — остановить: решение человека уже принято.
function Stop-LateStarts {
    if ($script:lateStops.Count -eq 0) { return }
    $script:processSnapshot = $null
    $fresh = @(Get-AgentStatusRows)
    foreach ($key in @($script:lateStops.Keys)) {
        $row = Find-RowByKey $fresh $key
        $late = $script:lateStops[$key]
        if ($row -and (Test-RowOccupied $row)) {
            if (Test-LauncherByHand $row $late.At) { Set-AgentOperatorIntent $row $false; continue }
            Write-SupervisorLog ('{0} встал после остановки, останавливаю' -f $row.Бот)
            $result = Stop-AgentRowsBounded @($row)
            if (@($result.Failed).Count -gt 0 -and (Get-Date) -lt $late.Until) { continue }
        }
        elseif ((Get-Date) -lt $late.Until) { continue }
        $script:lateStops.Remove($key)
    }
}

# -Collective — останавливает пауза или выход супервизора с агентами: это не решение о каждом из них, и агентов
# Claude и Codex отметка «остановлен человеком» не держит (секретаря — держит: его поднял бы сторож).
function Stop-AgentRowsBounded([object[]]$Rows, [int]$GraceSeconds = 25, [int]$VerifySeconds = 5, [int]$LockSeconds = (Get-AgentLockWaitSeconds), [scriptblock]$OnProgress = $null, [switch]$Collective) {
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
                if (-not $Collective -or $row.Kind -eq 'secretary') { Set-AgentOperatorIntent $row $true } else { Reset-AgentRaises $row }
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
        # Замок отпускает лаунчер, увидев выход агента и убрав за ним. Занят дольше предела — его уборка
        # зависла (снять) или на месте агента работает кто-то ещё.
        $locked = { param($entry) [bool]($entry.Row.Dir -and (Test-AgentInstanceLockHeld ([string]$entry.Row.Dir))) }
        $closing = @($sure | Where-Object { $_.Gone -and $_.Row.Dir })
        foreach ($entry in @($closing | Where-Object { & $locked $_ })) { if (-not $script:lockHeldSince[[string]$entry.Row.Dir]) { $script:lockHeldSince[[string]$entry.Row.Dir] = Get-Date } }
        & $waitFor $closing $LockSeconds { param($entry) -not (& $locked $entry) }
        $stuck = @($closing | Where-Object { & $locked $_ } | ForEach-Object { $_.Row })
        foreach ($row in $stuck) { $row | Add-Member -NotePropertyName LockStuck -NotePropertyValue $true -Force }
        $null = Stop-StuckLaunchers $stuck $report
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
