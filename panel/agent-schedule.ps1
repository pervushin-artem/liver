# Долговечное расписание агентов — что остаётся супервизору Windows.
#
# Задания, которые агент Claude ставит себе сам (CronCreate, ScheduleWakeup), живут ТОЛЬКО в
# памяти сессии: «nothing is written to disk, and the job is gone when Claude exits». Поэтому
# панель ведёт их копию на диске (panel-schedule.json рядом с состоянием агента), снимает её с
# транскрипта и сама поднимает агента к нужному часу. Все решения об этой копии — разбор
# транскрипта, слияние, сроки, отбор и отметка о выполнении — у ядра
# (console-core/durable-schedule.mjs, команды sweep и mark; зовёт их supervisor-schedule.ps1):
# те же функции, что у службы Linux и macOS. Здесь — путь к файлу копии (для журнала). У Codex
# расписание уже лежит на диске готовым, и выполняет его мост; к сроку его поднимает ядро
# (console-core/service/agent-work.mjs, Invoke-PendingWorkWake).
#
# Здесь только функции и никаких действий: модуль подключается тестом.

function Get-ScheduleStorePath([string]$AgentDir) {
    if (-not $AgentDir) { return '' }
    return (Join-Path $AgentDir 'panel-schedule.json')
}
