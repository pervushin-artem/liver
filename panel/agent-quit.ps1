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
# Теперь в три шага, с общим пределом:
#   1. каждому живому — просьба остановиться сразу: Claude и секретарь снимаются деревом
#      процессов, Codex получает stop.request (прервать ход, сохранить историю) — без ожидания;
#   2. одно общее ожидание агентов Codex, не больше GraceSeconds на всех; не вышедшие —
#      деревом процессов;
#   3. проверка, что процесс каждого действительно завершился (VerifySeconds).
# Итог — кто остановлен и кто нет с причиной: из него супервизор пишет ответ на команду.
# OnProgress вызывается на каждом шаге и в ожидании (сделано, всего, кого ждём): по нему
# супервизор пишет пульс, чтобы служба не выглядела зависшей.
#
# Процесс каждого агента берётся один раз, в начале, объектом [Diagnostics.Process] с
# открытым дескриптором: пока дескриптор открыт, Windows не отдаёт его номер другой
# программе, и «вышел ли» (HasExited) и «снять» относятся к тому самому процессу, а не к
# чужому, получившему освободившийся номер. Дескриптор не открылся (чужой процесс с
# повышенными правами) — тот ли это процесс, решает время его запуска.
# Снимок процессов (WMI, Get-ProcessSnapshot) — один на всех агентов, а не по снимку на
# каждого: зависший WMI ждётся один раз, а не по 20 секунд на агента. WMI не ответил —
# снимок без WMI (Toolhelp, console-core\platform\process-snapshot-win.cs). Не вышло и это —
# снимается только корень, и агент не засчитывается остановленным, даже если корень вышел:
# его дети могли остаться писать в папку, которую переезд собирается переносить.
#
# Процессы агента снимаются по заданию Windows его лаунчера (Stop-AgentJob): участник задания —
# процесс агента по принадлежности, чужая программа в нём быть не может. То же у службы Node —
# killAgent в console-core/platform/agent-stop.mjs.
# Задания нет (старая Windows, запрет политики) — дерево по снимку со временем запуска, никогда
# taskkill /T. На Windows номер
# родителя у сироты не меняется: программа, запущенная через выходящую сразу запускалку
# (Discord, Slack, Teams — Update.exe --processStart), навсегда помнит номер умершей
# запускалки. Когда этот номер достаётся процессу в дереве агента, taskkill /T и обход по
# одному ParentProcessId считают чужую программу его ребёнком и снимают её (так 30.12.2026
# пауза агентов закрыла Discord). Ребёнок, запущенный раньше своего «родителя», — сирота
# с чужим номером родителя: его не трогаем (Test-ProcessBornUnder в panel/agent-job.ps1; то же правило — bornUnder
# в console-core/platform/processes.mjs).

# Снимок процессов без WMI — Toolhelp (тот же код, что у помощника службы и уборки задания):
# ById номер → {ProcessId, ParentProcessId, CreationDate}. Сбой — исключение.
function Get-ProcessSnapshotWithoutWmi {
    if (-not ('LiverProcessSnapshot' -as [type])) {
        $source = [IO.File]::ReadAllText((Join-Path (Split-Path $PSScriptRoot -Parent) 'console-core\platform\process-snapshot-win.cs'), [Text.Encoding]::UTF8)
        Add-Type -TypeDefinition $source -ErrorAction Stop
    }
    $byId = @{}
    foreach ($line in ([LiverProcessSnapshot]::Take() -split "`n")) {
        $cells = $line.Split("`t")
        if ($cells.Count -lt 3 -or $cells[0] -notmatch '^\d+$') { continue }
        $created = $null
        if ($cells[2] -match '^\d+$') { $created = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$cells[2]).LocalDateTime }
        $byId[[int]$cells[0]] = [pscustomobject]@{ ProcessId = [int]$cells[0]; ParentProcessId = [int]$cells[1]; CreationDate = $created }
    }
    if ($byId.Count -eq 0) { throw 'Toolhelp: empty' }
    return $byId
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
    $failure = New-Object System.InvalidOperationException (Get-PanelText 'ps.quit.tree_unconfirmed' @{ pid = $RootProcessId; reason = $Reason })
    $failure.Data['LiverAgentTreeUnconfirmed'] = $true
    return $failure
}

# Лаунчер, в чьём задании работает процесс агента, и участники этого задания: сам процесс (строка
# называет лаунчер) или его прямой родитель. Выше не ищем: там уже могло бы быть задание другого
# агента, поднявшего панель из своей сессии. Задания нет — $null.
function Get-AgentJobOwner([int]$ProcessId) {
    $members = [LiverAgentJob]::MembersOf($ProcessId)
    if ($null -ne $members) { return [pscustomobject]@{ Launcher = $ProcessId; Members = $members } }
    $byId = Get-ProcessSnapshotWithoutWmi
    $process = $byId[$ProcessId]
    $parent = $(if ($process) { $byId[[int]$process.ParentProcessId] })
    if (-not $parent -or -not (Test-ProcessBornUnder $process $parent)) { return $null }
    $members = [LiverAgentJob]::MembersOf([int]$parent.ProcessId)
    if ($null -eq $members -or $members -notcontains $ProcessId) { return $null }
    return [pscustomobject]@{ Launcher = [int]$parent.ProcessId; Members = $members }
}

# Остановка агента по заданию его лаунчера: снимаются участники задания, кроме служб панели под
# агентом, других агентов и самого вызывающего (Invoke-AgentReap). Лаунчер не снимается: увидев
# выход агента, он убирает оставшееся, отпускает замок и выходит, а вкладка закрывается штатно; назван
# он сам — снимается последним. $true — снято; $false — задания нет или уборка не удалась: решает снимок.
function Stop-AgentJob([int]$RootProcessId) {
    try {
        Import-AgentJobTypes
        $owner = Get-AgentJobOwner $RootProcessId
        if (-not $owner) { return $false }
        $others = @($owner.Members | Where-Object { $_ -ne $owner.Launcher -and $_ -ne $PID })
        if ($others.Count -gt 0) { $null = Invoke-AgentReap $others '' $owner.Launcher -Now }
    }
    catch { return $false }   # старая Windows, запрет политики, нет node: дерево снимется по снимку
    if ($owner.Launcher -eq $RootProcessId) { Stop-Process -Id $RootProcessId -Force -ErrorAction SilentlyContinue }
    return $true
}

function Stop-AgentTree([int]$RootProcessId) {
    # Сначала — по заданию лаунчера: процессы агента известны по принадлежности, а не по номерам
    # родителей. Дерево по снимку ниже — запасной путь для лаунчера без задания.
    if (Stop-AgentJob $RootProcessId) { return }

    $snapshot = Get-ProcessSnapshot
    if (-not $snapshot.ById[$RootProcessId]) {
        if ($snapshot.ById.Count -gt 0 -or -not (Get-Process -Id $RootProcessId -ErrorAction SilentlyContinue)) { return }
        # Снимок WMI пуст (WMI завис или отказал) — снимок без WMI. Не вышло и он: детей не
        # узнать — снимаем только корень, и снятие не подтверждено (исключение).
        $byId = $null
        try { $byId = Get-ProcessSnapshotWithoutWmi }
        catch {
            Stop-Process -Id $RootProcessId -Force -ErrorAction SilentlyContinue
            throw (New-AgentTreeUnconfirmedError $RootProcessId $_.Exception.Message)
        }
    }
    else { $byId = $snapshot.ById }

    # Потомки — тем же правилом, что участники задания: службы панели под агентом и другие агенты
    # живут. Уборка не удалась (нет node, политика) — снимаются все.
    $descendants = @(Get-ProcessTreeDescendants $byId $RootProcessId)
    if ($descendants.Count -gt 0) {
        try { $null = Invoke-AgentReap $descendants '' $RootProcessId -Now }
        catch { foreach ($processId in $descendants) { Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue } }
    }
    Stop-Process -Id $RootProcessId -Force -ErrorAction SilentlyContinue
}

# Ошибка остановки, после которой агента нельзя считать остановленным по одному корню.
function Test-AgentTreeUnconfirmed($ErrorRecord) {
    try { return [bool]$ErrorRecord.Exception.Data['LiverAgentTreeUnconfirmed'] } catch { return $false }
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

function Stop-AgentRowsBounded([object[]]$Rows, [int]$GraceSeconds = 25, [int]$VerifySeconds = 5, [scriptblock]$OnProgress = $null) {
    $entries = @()
    $report = {
        if (-not $OnProgress) { return }
        $done = @($entries | Where-Object { $_.Gone }).Count
        $waiting = @($entries | Where-Object { -not $_.Gone -and -not $_.Error } | ForEach-Object { $_.Name })
        try { & $OnProgress $done $Rows.Count $waiting } catch { }   # пульс — вспомогательный, его сбой не мешает остановке
    }
    # Один снимок процессов на весь шаг: каждая строка берёт его же.
    $script:processSnapshot = $null
    $script:processSnapshotHoldUntil = (Get-Date).AddSeconds($GraceSeconds + $VerifySeconds + 60)
    try {
        foreach ($row in @($Rows)) {
            $entry = [pscustomobject]@{ Row = $row; Name = [string]$row.Бот; Pid = [int]$row.ProcessId; Handle = (Get-AgentProcessHandle ([int]$row.ProcessId)); Pending = $false; Gone = $false; Error = ''; Unconfirmed = $false }
            try {
                Set-SecretaryOperatorIntent $row $true
                $answer = Stop-AgentFromRow $row -NoWait
                $entry.Pending = ($answer -eq 'pending')
            }
            catch { $entry.Error = $_.Exception.Message; $entry.Unconfirmed = Test-AgentTreeUnconfirmed $_ }
            if (-not $entry.Pending -and -not $entry.Error) { $entry.Gone = Test-AgentProcessGone $entry.Handle }
            $entries += $entry
            & $report
        }

        # Общее ожидание тех, кого попросили прервать ход (Codex).
        $deadline = (Get-Date).AddSeconds($GraceSeconds)
        $lastReport = Get-Date
        while ((Get-Date) -lt $deadline) {
            $waiting = @($entries | Where-Object { $_.Pending -and -not $_.Gone })
            if ($waiting.Count -eq 0) { break }
            Start-Sleep -Milliseconds 200
            foreach ($entry in $waiting) { $entry.Gone = Test-AgentProcessGone $entry.Handle }
            if (((Get-Date) - $lastReport).TotalSeconds -ge 1) { & $report; $lastReport = Get-Date }
        }
        # Снятие деревом — по свежему снимку, одному на всех не вышедших; вышедший за это время
        # не снимается: его номер мог достаться другой программе.
        $script:processSnapshot = $null
        foreach ($entry in @($entries | Where-Object { $_.Pending -and -not $_.Gone })) {
            $entry.Gone = Test-AgentProcessGone $entry.Handle
            if ($entry.Gone) { continue }
            try { $null = Stop-AgentFromRow $entry.Row -Kill } catch { $entry.Error = $_.Exception.Message; $entry.Unconfirmed = Test-AgentTreeUnconfirmed $_ }
        }

        # Проверка: процесс каждого должен завершиться. Не подтверждённое снятие дерева
        # остаётся отказом: вышедший корень не значит, что вышли его дети.
        $deadline = (Get-Date).AddSeconds($VerifySeconds)
        do {
            foreach ($entry in @($entries | Where-Object { -not $_.Gone -and -not $_.Unconfirmed })) { $entry.Gone = Test-AgentProcessGone $entry.Handle }
            if (@($entries | Where-Object { -not $_.Gone -and -not $_.Unconfirmed }).Count -eq 0) { break }
            Start-Sleep -Milliseconds 200
        } while ((Get-Date) -lt $deadline)
        & $report
    }
    finally {
        # Снимок больше не держится: следующий проход статуса видит процессы заново.
        $script:processSnapshotHoldUntil = [DateTime]::MinValue
        $script:processSnapshot = $null
        foreach ($entry in $entries) { if ($entry.Handle) { try { $entry.Handle.Process.Dispose() } catch { } } }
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
