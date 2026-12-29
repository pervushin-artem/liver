# Долговечное расписание агентов — что остаётся супервизору Windows (директива оператора 03.09.2026).
#
# Задания, которые агент Claude ставит себе сам (CronCreate, ScheduleWakeup), живут ТОЛЬКО в
# памяти сессии: «nothing is written to disk, and the job is gone when Claude exits». Поэтому
# панель ведёт их копию на диске (panel-schedule.json рядом с состоянием агента), снимает её с
# транскрипта и сама поднимает агента к нужному часу. Все решения об этой копии — разбор
# транскрипта, слияние, сроки, отбор и отметка о выполнении — у ядра
# (console-core/durable-schedule.mjs, команды sweep и mark; зовёт их supervisor-schedule.ps1):
# те же функции, что у службы Linux и macOS. Здесь — путь к файлу копии (для журнала) и сроки
# Codex, у которого расписание уже лежит на диске готовым.
#
# Здесь только функции и никаких действий: модуль подключается тестом.

function Get-ScheduleStorePath([string]$AgentDir) {
    if (-not $AgentDir) { return '' }
    return (Join-Path $AgentDir 'panel-schedule.json')
}

# --- Сроки Codex --------------------------------------------------------------
#
# У Codex расписание уже лежит на диске готовым: у каждого крона проставлен
# `nextRunAt`, у разового пробуждения — `runAt`. Собственный планировщик моста
# берёт задание фильтром «срок <= сейчас», то есть ДОГОНЯЕТ пропущенное: если
# мост был выключен и срок прошёл, задание сработает сразу после подъёма.
#
# Поэтому панели здесь не нужно ни зеркало, ни отправка задания — достаточно
# поднять агента к сроку, а дальше мост сделает всё сам, ровно как задумано его
# авторами. Двойного выполнения при этом не возникает по построению: пока мост
# жив, он единственный исполнитель; пока он выключен, исполнять некому вовсе.
#
# Отработанное мост убирает сам (`removeWakeup` до хода, новый `nextRunAt` после
# крона), поэтому поднятый агент не будит себя снова по той же записи.
function Get-CodexNextDue([string]$AgentDir, $Now) {
    if (-not $AgentDir) { return [pscustomobject]@{ Known = $false; DueAt = $null } }
    $file = Join-Path $AgentDir 'state\schedule.json'
    if (-not (Test-Path -LiteralPath $file)) {
        # Отсутствие файла — законное «расписаний не заводили», а не незнание.
        return [pscustomobject]@{ Known = $true; DueAt = $null }
    }
    try { $schedule = Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json }
    catch { return [pscustomobject]@{ Known = $false; DueAt = $null } }

    $moments = @()
    foreach ($cron in @($schedule.crons)) {
        # Просроченное по TTL задание мост при подъёме просто удалит — поднимать
        # агента ради этого незачем.
        if ($cron.expiresAt) {
            try { if ((([DateTime]$cron.expiresAt).ToUniversalTime()) -le $Now) { continue } } catch { }
        }
        if (-not $cron.nextRunAt) { continue }
        try { $moments += ([DateTime]$cron.nextRunAt).ToUniversalTime() } catch { }
    }
    foreach ($wakeup in @($schedule.wakeups)) {
        if (-not $wakeup.runAt) { continue }
        try { $moments += ([DateTime]$wakeup.runAt).ToUniversalTime() } catch { }
    }

    if ($moments.Count -eq 0) { return [pscustomobject]@{ Known = $true; DueAt = $null } }
    return [pscustomobject]@{ Known = $true; DueAt = (@($moments | Sort-Object)[0]) }
}

# Пора ли поднимать спящего агента Codex.
#
# Поднимаем с запасом до срока: мосту нужно время на старт, а иначе задание
# выполнится позже назначенного. Запас небольшой — минуты; ждать со включённым
# агентом дольше значило бы платить памятью за ожидание.
function Test-CodexWakeDue($NextDue, $Now, [int]$LeadMinutes) {
    if (-not $NextDue -or -not $NextDue.Known) { return $false }
    if (-not $NextDue.DueAt) { return $false }
    return (($NextDue.DueAt.AddMinutes(-$LeadMinutes)) -le $Now)
}
