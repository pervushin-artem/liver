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
# дерево снимает taskkill /T (Stop-ProcessTreeWithoutWmi ниже); не подтвердил,
# что снял всех, — агент не засчитывается остановленным, даже если корневой процесс вышел:
# его дети могли остаться писать в папку, которую переезд собирается переносить.

# Дерево процессов без WMI: taskkill /T находит детей сам, без Win32_Process. Windows не
# снимает детей вместе с родителем — снять один корневой лаунчер значило бы оставить
# claude.exe, node, app-server Codex и детей MCP писать в папки агента, а переезд считал бы
# агента остановленным. Код taskkill не 0 (кого-то не снял) или он не уложился в предел —
# снятие не подтверждено: исключение с меткой LiverAgentTreeUnconfirmed, и
# Stop-AgentRowsBounded не засчитывает агента остановленным, даже когда корень вышел.
function Stop-ProcessTreeWithoutWmi([int]$RootProcessId, [int]$TimeoutMs = 15000) {
    $reason = ''
    try {
        $info = New-Object System.Diagnostics.ProcessStartInfo
        $info.FileName = Join-Path ([Environment]::GetFolderPath('System')) 'taskkill.exe'
        $info.Arguments = ('/PID {0} /T /F' -f $RootProcessId)
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.RedirectStandardOutput = $true
        $info.RedirectStandardError = $true
        $kill = [System.Diagnostics.Process]::Start($info)
        try {
            $null = $kill.StandardOutput.ReadToEndAsync()
            $null = $kill.StandardError.ReadToEndAsync()
            if (-not $kill.WaitForExit($TimeoutMs)) {
                try { $kill.Kill() } catch { }
                $reason = 'taskkill: timeout'
            }
            elseif ($kill.ExitCode -ne 0) { $reason = ('taskkill: {0}' -f $kill.ExitCode) }
        }
        finally { $kill.Dispose() }
    }
    catch { $reason = $_.Exception.Message }
    if ($reason) { throw (New-AgentTreeUnconfirmedError $RootProcessId $reason) }
}

function New-AgentTreeUnconfirmedError([int]$RootProcessId, [string]$Reason) {
    $failure = New-Object System.InvalidOperationException (Get-PanelText 'ps.quit.tree_unconfirmed' @{ pid = $RootProcessId; reason = $Reason })
    $failure.Data['LiverAgentTreeUnconfirmed'] = $true
    return $failure
}

function Stop-AgentTree([int]$RootProcessId) {
    $snapshot = Get-ProcessSnapshot
    if (-not $snapshot.ById[$RootProcessId]) {
        # Снимок пуст (WMI завис или отказал): детей по снимку не узнать — дерево снимает
        # taskkill /T (Stop-ProcessTreeWithoutWmi), не подтвердил — исключение.
        if ($snapshot.ById.Count -eq 0 -and (Get-Process -Id $RootProcessId -ErrorAction SilentlyContinue)) {
            Stop-ProcessTreeWithoutWmi $RootProcessId
        }
        return
    }

    $descendants = @()
    $frontier = @($RootProcessId)
    while ($frontier.Count -gt 0) {
        $parentIds = @($frontier)
        $frontier = @($snapshot.ById.Values | Where-Object {
            $parentIds -contains [int]$_.ParentProcessId
        } | ForEach-Object { [int]$_.ProcessId })
        $descendants += $frontier
    }

    foreach ($processId in @($descendants | Sort-Object -Descending -Unique)) {
        Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue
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
