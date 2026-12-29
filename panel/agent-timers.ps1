# Собственные таймеры агентов (замечание оператора 03.09.2026).
#
# Часть агентов ставит себе повторяющиеся задания — «раз в час», «раз в
# несколько часов» — и делает работу по ним сама. Усыплённый агент такое задание
# НЕ отработает, поэтому режим сна обязан их различать.
#
# Задания Claude живут ТОЛЬКО в памяти сессии. Дословно из описания инструмента
# CronCreate: «Jobs live only in this Claude session — nothing is written to disk,
# and the job is gone when Claude exits». Поэтому сначала правило было простым:
# агент с живыми таймерами не усыпляется вовсе.
#
# Сейчас это правило снято, и модуль отвечает на другой вопрос — какие задания
# панель умеет вести за агента (`console-core/durable-schedule.mjs`), а какие нет. Первое сну не
# мешает, второе запрещает сон.
#
# Единственный внешний след задания — запись о ВЫЗОВЕ инструмента в транскрипте.
# Поиск подстрокой здесь не годится: слово «CronCreate» попадает в транскрипт и
# когда агент просто читал описание инструмента, и в тексте вроде этого
# комментария. Поэтому строки разбираются как JSON, и считаются только настоящие
# записи tool_use.
#
# Два вида заданий, и разница решает, может ли агент спать.
#
# ПЕРЕНОСИМЫЕ (CronCreate) — у них есть cron-выражение, панель ведёт их копию на
# диске (console-core/durable-schedule.mjs) и поднимает агента к сроку сама. Такому агенту спать
# МОЖНО: расписание переживёт и выключение, и перезапуск.
#
# Отложенное пробуждение (ScheduleWakeup) — «разбуди меня через столько-то».
# Часа срабатывания у него нет, но есть момент постановки и величина задержки,
# а значит точный срок вычисляется. С 03.09.2026 панель держит и его на диске
# (console-core/durable-schedule.mjs), поэтому оно тоже ПЕРЕНОСИМО и сну не мешает.
#
# Непереносимых заданий на сегодня не осталось вовсе — набор пуст намеренно, а не
# по недосмотру. Если появится вид задания, который панель вести не сможет, его
# место здесь, и тогда агент с ним перестанет спать.
$script:timerDurableTools = @('CronCreate', 'ScheduleWakeup')
$script:timerVolatileTools = @()
$script:timerDeleteTools = @('CronDelete')

# $Since — момент запуска ТЕКУЩЕГО процесса агента. Он обязателен по существу, а
# не для скорости: транскрипт продолжается через перезапуски (сессия
# восстанавливается), а задания — нет, они умирают вместе с процессом. Без
# отсечки по времени агент, однажды заведший себе таймер, не уснул бы уже
# никогда — даже спустя недели после того, как тот таймер перестал существовать.
function Get-ClaudeTimerCount([string]$TranscriptPath, $Since) {
    if (-not $TranscriptPath -or -not (Test-Path -LiteralPath $TranscriptPath)) {
        # Незнание — не то же самое, что «таймеров нет». Отдать здесь ноль
        # значило бы разрешить сон агенту, о котором нам ничего не известно.
        return [pscustomobject]@{ Known = $false; Count = 0; Durable = 0; Volatile = 0 }
    }

    $durable = 0
    $volatile = 0
    $deleted = 0
    try {
        foreach ($line in [IO.File]::ReadLines($TranscriptPath)) {
            # Дешёвый предварительный отсев: разбирать JSON у каждой строки
            # многомегабайтного транскрипта незачем.
            if ($line.IndexOf('Cron', [StringComparison]::Ordinal) -lt 0 -and
                $line.IndexOf('ScheduleWakeup', [StringComparison]::Ordinal) -lt 0) { continue }

            try { $record = $line | ConvertFrom-Json } catch { continue }
            if ($record.type -ne 'assistant') { continue }
            if ($Since -and $record.timestamp) {
                # Запись старше текущего процесса — её задание уже мертво.
                try { if (([DateTime]$record.timestamp).ToUniversalTime() -lt $Since) { continue } }
                catch { }   # без разбираемой отметки времени считаем запись живой
            }
            foreach ($part in @($record.message.content)) {
                if ($part.type -ne 'tool_use') { continue }
                if ($script:timerDurableTools -contains [string]$part.name) { $durable++ }
                elseif ($script:timerVolatileTools -contains [string]$part.name) { $volatile++ }
                elseif ($script:timerDeleteTools -contains [string]$part.name) { $deleted++ }
            }
        }
    }
    catch { return [pscustomobject]@{ Known = $false; Count = 0; Durable = 0; Volatile = 0 } }

    # Снятия относим к переносимым: CronDelete снимает именно их.
    $durable = $durable - $deleted
    if ($durable -lt 0) { $durable = 0 }
    return [pscustomobject]@{ Known = $true; Count = ($durable + $volatile); Durable = $durable; Volatile = $volatile }
}

# Агент Claude в режиме «сессия на чат» (роутер claude-router/router.mjs). Своего
# расписания у его сессий нет: CronCreate, ScheduleWakeup и прочее расписание сессии
# запрещены во всех профилях (DENIED_TOOLS_ALL в claude-router/session-runner.mjs,
# проверяет tests/test-service-sleep.mjs). Таймеры панели ведёт демон таймеров, и спящего
# агента панель к сроку поднимает сама. Значит, известно точно: непереносимых заданий нет.
#
# Раньше роутер шёл через транскрипт общей сессии, а её id лаунчер в этом режиме уносит в
# session.shared.id: транскрипт «не прочитан», и роутер не засыпал никогда (29.12.2026).
function Get-ChatRouterTimerCount {
    return [pscustomobject]@{ Known = $true; Count = 0; Durable = 0; Volatile = 0 }
}

function Get-CodexTimerCount([string]$AgentDir) {
    if (-not $AgentDir) { return [pscustomobject]@{ Known = $false; Count = 0; Durable = 0; Volatile = 0 } }
    $file = Join-Path $AgentDir 'state\schedule.json'
    if (-not (Test-Path -LiteralPath $file)) {
        # У Codex отсутствие файла — законное «расписаний не заводили», в
        # отличие от Claude, где отсутствие транскрипта означает незнание.
        return [pscustomobject]@{ Known = $true; Count = 0; Durable = 0; Volatile = 0 }
    }
    try { $schedule = Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json }
    catch { return [pscustomobject]@{ Known = $false; Count = 0; Durable = 0; Volatile = 0 } }

    # Задания Codex ПЕРЕНОСИМЫ, то есть сну не мешают. У них на диске проставлен
    # готовый срок (`nextRunAt`/`runAt`), панель поднимает агента к этому сроку, а
    # выполняет задание его собственный мост — он же догоняет пропущенное
    # фильтром «срок <= сейчас». Двойного выполнения не возникает по построению:
    # пока мост жив, он единственный исполнитель; пока выключен — исполнять
    # некому вовсе.
    $count = @($schedule.crons).Count + @($schedule.wakeups).Count
    return [pscustomobject]@{ Known = $true; Count = $count; Durable = $count; Volatile = 0 }
}

# Можно ли выключать агента, не потеряв его работу по расписанию.
#
# Мешают только НЕПЕРЕНОСИМЫЕ задания: переносимые панель забрала себе и поднимет
# агента к сроку сама — держать его поднятым ради них значило бы платить памятью
# за работу, которая уже обеспечена.
#
# Неизвестность приравнена к «спать нельзя»: цена ошибки несимметрична. Лишний
# поднятый агент стоит памяти, и это видно в панели; ошибочно усыплённый теряет
# работу молча, а у Claude — безвозвратно.
function Test-TimersAllowSleep($Timers) {
    if (-not $Timers) { return $false }
    if (-not $Timers.Known) { return $false }
    return ([int]$Timers.Volatile -eq 0)
}
