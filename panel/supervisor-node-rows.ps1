# Строки статуса по ответу решателя на Node (console-core\service\windows-part.mjs): состояние, процесс,
# канал, последнее сообщение и срок лимита берутся из него, остальное в строке — своё. Включает это
# $script:nodeDecides.Rows в launch-all.ps1; работает только вместе с решателем (supervisor-shadow.ps1).
#
# Проход строится от ответа: подошёл срок — снимок и запрос, на ближайшем тике с готовым ответом — строки.
# Своя лестница (Get-…OwnLook) остаётся на всё, на что ответа нет: решатель лежит или молчит, строки нужны
# немедленно (перед запуском), снимок уже другой, ответ об этом агенте — сбой. Как устроено —
# docs\АРХИТЕКТУРА.md, «Решатель Windows».
#
# Модуль супервизора Windows: подключается точкой из panel\launch-all.ps1 и держит только функции.

# Ждёт ли проход, которому пора с $Due, ответа решателя: $true — строить строки рано. Первый раз — спрашивает.
# Вопрос, заданный до $Due, не годится: с тех пор что-то случилось (вышел процесс, исполнена команда).
function Test-NodeRowsAwaited([datetime]$Due) {
    if (-not $script:nodeDecides.Rows -or -not $script:shadow) { return $false }
    Receive-ShadowAnswer
    if (-not $script:shadow) { return $false }   # сверка сломалась и выключилась
    $asked = $script:shadow.Ahead
    if ($asked -and $asked.CapturedAt -ge $Due) {
        return ([bool]$script:shadow.WaitingSince -and ((Get-Date) - $asked.CapturedAt).TotalSeconds -lt $script:shadow.AheadSeconds)
    }
    if ($script:shadow.WaitingSince) { return $false }
    Request-ShadowRows $script:latestRows
    return [bool]($script:shadow -and $script:shadow.WaitingSince)
}

# Ответ решателя о нынешнем снимке процессов: ключ агента -> его строка; $null — ответа нет.
function Get-NodeRows {
    if (-not $script:nodeDecides.Rows -or -not $script:shadow) { return $null }
    $answer = $script:shadow.Answer
    if (-not $answer -or -not [object]::ReferenceEquals($answer.Snapshot, $script:processSnapshot)) { return $null }
    return $answer.Rows
}

# Время решателя (мс эпохи) — местное, как в строках.
function ConvertFrom-NodeTime($Ms) {
    if (-not $Ms) { return $null }
    return [DateTimeOffset]::FromUnixTimeMilliseconds([long]$Ms).LocalDateTime
}

# Что с агентом $Key по ответу решателя (New-AgentLook) или $null — считать самому.
function Get-NodeLook([string]$Key, [string]$Engine, [string]$Dir) {
    $rows = Get-NodeRows
    $their = $(if ($rows) { $rows[$Key] })
    # «Запущен вручную» решает замок экземпляра, а его видит только супервизор (Set-RowLockState).
    if (-not $their -or $their.error -or [string]$their.state -eq 'manual' -or -not $script:agentStates[[string]$their.state]) { return $null }
    $process = $null
    if ([int]$their.pid -gt 0) {
        $process = $script:processSnapshot.ById[[int]$their.pid]
        if (-not $process) { return $null }
    }
    $seen = @{
        State = [string]$their.state; Process = $process; ProcessIds = @($their.pids | ForEach-Object { [int]$_ }); Channel = [bool]$their.channel; InTab = [bool]$their.tab
        Router = [bool]$their.router; Helpers = [bool]$their.helpers; LastActivity = (ConvertFrom-NodeTime $their.lastActivity); FromNode = $true
    }
    if ($their.limitUntil) { $seen.LimitUntil = ConvertTo-IsoTime (ConvertFrom-NodeTime $their.limitUntil) }
    if ($seen.State -eq 'duplicate') { $seen.Args = @($seen.ProcessIds.Count) }
    $engineInfo = $(if ($Engine -ne 'secretary') { Get-EngineInfo $Engine })
    $claudeCode = $engineInfo -and $engineInfo.harness -eq 'claude'
    # Отметки своей лестницы живут дальше: по ним решают запуск, замок и память нового решателя.
    if ($process) { $script:launchRequestedAt.Remove($Dir) }
    if ($claudeCode) {
        if ($process) { $null = Test-ChannelLossConfirmed $script:channelLostAt $Dir $seen.Channel (Get-Date) } else { $script:channelLostAt.Remove($Dir) }
    }
    if ($process -and $engineInfo -and (-not $claudeCode -or $seen.Router)) {
        $status = Read-ChatRouterStatus $Dir ([int]$process.ProcessId) $engineInfo
        if ($status) { $seen.Chats = @($status.chats) }
    }
    # Обрыв разбирает будильник (agent-wake.ps1): ему нужны сама ошибка и её вид.
    if ($claudeCode -and $process -and -not $seen.Router -and $seen.State -in @('api-stall', 'limit', 'need-login')) {
        $activity = Get-ClaudeAgentActivity $Dir (Get-ProcessCreation $process)
        $seen.Stall = $activity.Stall
        $seen.StallKind = $activity.StallKind
        $attempts = Get-WakeAttempts $Dir
        if ($seen.State -eq 'api-stall' -and $attempts -gt 0) { $seen.Args = @($attempts, $wakeMaxAttempts) }
    }
    return New-AgentLook $seen
}
