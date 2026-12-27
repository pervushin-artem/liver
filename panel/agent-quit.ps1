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

function Test-AgentProcessGone([int]$ProcessId) {
    if ($ProcessId -le 0) { return $true }
    return (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue))
}

function Stop-AgentRowsBounded([object[]]$Rows, [int]$GraceSeconds = 25, [int]$VerifySeconds = 5, [scriptblock]$OnProgress = $null) {
    $entries = @()
    $report = {
        if (-not $OnProgress) { return }
        $done = @($entries | Where-Object { $_.Gone }).Count
        $waiting = @($entries | Where-Object { -not $_.Gone -and -not $_.Error } | ForEach-Object { $_.Name })
        try { & $OnProgress $done $Rows.Count $waiting } catch { }   # пульс — вспомогательный, его сбой не мешает остановке
    }
    foreach ($row in @($Rows)) {
        $entry = [pscustomobject]@{ Row = $row; Name = [string]$row.Бот; Pid = [int]$row.ProcessId; Pending = $false; Gone = $false; Error = '' }
        try {
            Set-SecretaryOperatorIntent $row $true
            $answer = Stop-AgentFromRow $row -NoWait
            $entry.Pending = ($answer -eq 'pending')
        }
        catch { $entry.Error = $_.Exception.Message }
        if (-not $entry.Pending -and -not $entry.Error) { $entry.Gone = Test-AgentProcessGone $entry.Pid }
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
        foreach ($entry in $waiting) { $entry.Gone = Test-AgentProcessGone $entry.Pid }
        if (((Get-Date) - $lastReport).TotalSeconds -ge 1) { & $report; $lastReport = Get-Date }
    }
    foreach ($entry in @($entries | Where-Object { $_.Pending -and -not $_.Gone })) {
        try { $null = Stop-AgentFromRow $entry.Row -Kill } catch { $entry.Error = $_.Exception.Message }
    }

    # Проверка: процесс каждого должен завершиться.
    $deadline = (Get-Date).AddSeconds($VerifySeconds)
    do {
        foreach ($entry in @($entries | Where-Object { -not $_.Gone })) { $entry.Gone = Test-AgentProcessGone $entry.Pid }
        if (@($entries | Where-Object { -not $_.Gone }).Count -eq 0) { break }
        Start-Sleep -Milliseconds 200
    } while ((Get-Date) -lt $deadline)
    & $report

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
