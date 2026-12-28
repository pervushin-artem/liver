# Проверка долговечного расписания исполнением, а не чтением.
#
# Формы записей взяты с ЖИВОГО транскрипта 03.09.2026: задание было создано
# по-настоящему, снято с диска и затем удалено. Придуманные по памяти формы
# проверяли бы фантазию автора, а не разбор.
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path (Split-Path $PSScriptRoot -Parent) 'panel\agent-schedule.ps1')

$failed = 0
$passed = 0

function Assert-True([string]$Name, [bool]$Actual, [bool]$Expected = $true) {
    if ($Actual -eq $Expected) {
        $script:passed++
        Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green
    }
    else {
        $script:failed++
        Write-Host ("  ПРОВАЛ {0}: ждали {1}, получили {2}" -f $Name, $Expected, $Actual) -ForegroundColor Red
    }
}

function Assert-Equal([string]$Name, $Actual, $Expected) {
    if ("$Actual" -eq "$Expected") {
        $script:passed++
        Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green
    }
    else {
        $script:failed++
        Write-Host ("  ПРОВАЛ {0}: ждали '{1}', получили '{2}'" -f $Name, $Expected, $Actual) -ForegroundColor Red
    }
}

function New-ScheduleTranscript([string[]]$Lines) {
    $path = Join-Path ([IO.Path]::GetTempPath()) ("agent-schedule-{0}.jsonl" -f [guid]::NewGuid())
    [IO.File]::WriteAllText($path, (($Lines -join "`n") + "`n"), (New-Object Text.UTF8Encoding $false))
    return $path
}

# Дословные формы с живого транскрипта.
$useCreate = '{"type":"assistant","timestamp":"2026-09-03T00:20:00.000Z","message":{"content":[{"type":"tool_use","id":"toolu_AAA","name":"CronCreate","input":{"cron":"17 4 29 2 *","prompt":"Пробник","recurring":false}}]}}'
$resCreate = '{"type":"user","timestamp":"2026-09-03T00:20:01.000Z","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_AAA","content":"Scheduled one-shot task 2c6ed0f3 (17 4 29 2 *). Session-only (not written to disk, dies when Claude exits). It will fire once then auto-delete."}]}}'
$useDelete = '{"type":"assistant","timestamp":"2026-09-03T00:21:00.000Z","message":{"content":[{"type":"tool_use","id":"toolu_BBB","name":"CronDelete","input":{"id":"2c6ed0f3"}}]}}'

$useHourly = '{"type":"assistant","timestamp":"2026-09-03T00:10:00.000Z","message":{"content":[{"type":"tool_use","id":"toolu_CCC","name":"CronCreate","input":{"cron":"7 * * * *","prompt":"Часовая проверка","recurring":true}}]}}'
$resHourly = '{"type":"user","timestamp":"2026-09-03T00:10:01.000Z","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_CCC","content":"Scheduled recurring task 9f01ab22 (7 * * * *)."}]}}'

$mention = '{"type":"assistant","timestamp":"2026-09-03T00:05:00.000Z","message":{"content":[{"type":"text","text":"Могу поставить CronCreate раз в час."}]}}'

Write-Host 'Восстановление расписания из транскрипта:' -ForegroundColor Cyan

$p = New-ScheduleTranscript @($mention, $useHourly, $resHourly)
try {
    $found = Read-TranscriptCronJobs $p
    Assert-True 'транскрипт прочитан' $found.Known
    Assert-Equal 'найдено одно задание' (@($found.Jobs).Count) 1
    Assert-Equal 'выражение сохранено' (@($found.Jobs)[0].Cron) '7 * * * *'
    Assert-Equal 'текст задания сохранён' (@($found.Jobs)[0].Prompt) 'Часовая проверка'
    Assert-True 'повторяемость сохранена' ([bool](@($found.Jobs)[0].Recurring))
}
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

# Упоминание словами — не задание. Тот же класс ошибки, что в agent-timers.ps1:
# на живом транскрипте в 244 МБ таких упоминаний полно.
$p = New-ScheduleTranscript @($mention)
try { Assert-Equal 'упоминание в тексте заданием не считается' (@((Read-TranscriptCronJobs $p).Jobs).Count) 0 }
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

# Снятое задание не должно воскреснуть: панель подняла бы агента ради работы,
# которую он сам отменил.
$p = New-ScheduleTranscript @($useCreate, $resCreate, $useDelete)
try { Assert-Equal 'снятое задание исчезает' (@((Read-TranscriptCronJobs $p).Jobs).Count) 0 }
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

# Удаление сопоставляется по идентификатору ИЗ ТЕКСТА ответа. Чужой
# идентификатор не должен задевать соседнее задание.
$p = New-ScheduleTranscript @($useCreate, $resCreate, $useHourly, $resHourly, $useDelete)
try {
    $rest = @((Read-TranscriptCronJobs $p).Jobs)
    Assert-Equal 'удалено ровно одно, соседнее уцелело' ($rest.Count) 1
    Assert-Equal 'уцелело именно часовое' ($rest[0].Cron) '7 * * * *'
}
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

# Вызов, ответ на который ещё не пришёл, заданием пока НЕ считается, а граница
# разбора откатывается к нему: ответ придёт следующей строкой, и обрезать
# приращение здесь значило бы навсегда потерять связь «задание — его снятие».
$p = New-ScheduleTranscript @($useHourly)
try {
    $partial = Read-TranscriptCronJobs $p
    Assert-Equal 'вызов без ответа заданием ещё не считается' (@($partial.Jobs).Count) 0
    Assert-Equal 'граница откатилась к незавершённому вызову' ($partial.Offset) 0
}
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

# Но откат не может быть вечным: если после повисшего вызова дописан уже
# мегабайт, ответа не будет никогда, и держать границу на нём значило бы вернуться
# к полному разбору файла — ровно к тому, от чего уходили.
$filler = @(1..900 | ForEach-Object { '{"type":"assistant","message":{"content":[{"type":"text","text":"' + ('x' * 1200) + '"}]}}' })
$p = New-ScheduleTranscript (@($useHourly) + $filler)
try {
    $capped = Read-TranscriptCronJobs $p
    Assert-Equal 'повисший вызов в итоге принимается заданием' (@($capped.Jobs).Count) 1
    Assert-True 'и граница разбора сдвигается вперёд' ($capped.Offset -gt 0)
}
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

# Незнание отличается от «заданий нет»: иначе недоступный транскрипт выглядел бы
# как чистое расписание, и панель молча перестала бы что-либо выполнять.
$absent = Read-TranscriptCronJobs (Join-Path ([IO.Path]::GetTempPath()) 'нет-такого.jsonl')
Assert-True 'без транскрипта — незнание, а не пустое расписание' (-not $absent.Known)

Write-Host 'Слияние с сохранённым:' -ForegroundColor Cyan

$now = [DateTime]::Parse('2026-09-03T12:00:00Z').ToUniversalTime()
$fresh = @([pscustomobject]@{ Id = 'toolu_CCC'; Cron = '7 * * * *'; Prompt = 'п'; Recurring = $true
    CreatedAt = '2026-09-03T00:10:00.000Z'; ResultText = 'r'; LastRunAt = '' })

# Время последнего срабатывания — единственное, ради чего хранится файл: без него
# панель повторяла бы задание при каждом своём перезапуске.
$stored = @([pscustomobject]@{ Id = 'toolu_CCC'; Cron = '7 * * * *'; Prompt = 'п'
    Recurring = $true; CreatedAt = '2026-09-03T00:10:00.000Z'; ResultText = 'r'
    LastRunAt = '2026-09-03T11:07:00.000Z' })
$merged = Merge-DurableSchedule $stored $fresh $now
Assert-Equal 'время последнего запуска сохраняется' (@($merged)[0].LastRunAt) '2026-09-03T11:07:00.000Z'

$mergedNew = Merge-DurableSchedule @() $fresh $now
Assert-Equal 'новое задание принимается' (@($mergedNew).Count) 1
Assert-Equal 'у нового запусков ещё не было' (@($mergedNew)[0].LastRunAt) ''

# Срок жизни взят из поведения самого Claude Code: повторяющееся задание живёт
# семь дней. Без этого панель воскрешала бы задание, о котором давно забыли.
$old = @([pscustomobject]@{ Id = 'x'; Cron = '7 * * * *'; Prompt = 'п'; Recurring = $true
    CreatedAt = '2026-08-20T00:00:00.000Z'; ResultText = 'r'; LastRunAt = '' })
Assert-Equal 'задание старше семи дней истекает' (@(Merge-DurableSchedule @() $old $now)).Count 0

$almost = @([pscustomobject]@{ Id = 'y'; Cron = '7 * * * *'; Prompt = 'п'; Recurring = $true
    CreatedAt = '2026-08-30T00:00:00.000Z'; ResultText = 'r'; LastRunAt = '' })
Assert-Equal 'задание младше семи дней остаётся' (@(Merge-DurableSchedule @() $almost $now)).Count 1

# Одноразовое задание после срабатывания уходит: повтор «напомни в 14:30» на
# следующий день — не услуга, а поломка.
$once = @([pscustomobject]@{ Id = 'z'; Cron = '30 14 3 9 *'; Prompt = 'п'; Recurring = $false
    CreatedAt = '2026-09-03T00:00:00.000Z'; ResultText = 'r'; LastRunAt = '' })
Assert-Equal 'одноразовое до срабатывания живёт' (@(Merge-DurableSchedule @() $once $now)).Count 1
$onceDone = @([pscustomobject]@{ Id = 'z'; Cron = '30 14 3 9 *'; Prompt = 'п'
    Recurring = $false; CreatedAt = '2026-09-03T00:00:00.000Z'; ResultText = 'r'
    LastRunAt = '2026-09-03T11:30:00.000Z' })
Assert-Equal 'одноразовое после срабатывания уходит' (@(Merge-DurableSchedule $onceDone $once $now)).Count 0

Write-Host 'Что панель берётся выполнить:' -ForegroundColor Cyan

$job = [pscustomobject]@{ Id = 'j1'; Cron = '7 * * * *'; Prompt = 'п'; Recurring = $true
    CreatedAt = '2026-09-03T00:10:00.000Z'; ResultText = 'r'; LastRunAt = '' }
$due = @{ 'j1' = @{ Due = $true } }
$notDue = @{ 'j1' = @{ Due = $false } }

Assert-Equal 'срок настал — выполняем' (@(Select-FirableJobs @($job) $due $null)).Count 1
Assert-Equal 'срок не настал — не выполняем' (@(Select-FirableJobs @($job) $notDue $null)).Count 0

# Молчание про кривое выражение хуже несработавшего задания: выглядит нормальной
# работой. Поэтому задание без вердикта не выполняется.
Assert-Equal 'без вердикта не выполняем' (@(Select-FirableJobs @($job) @{} $null)).Count 0
Assert-Equal 'с ошибкой разбора не выполняем' `
    (@(Select-FirableJobs @($job) @{ 'j1' = @{ Due = $false; Error = 'кривой cron' } } $null)).Count 0

# Двойное срабатывание — главный дефект этой подсистемы. Задание, заведённое
# ПОСЛЕ старта текущего процесса, живо у агента в памяти, и он выполнит его сам.
$startedBefore = [DateTime]::Parse('2026-09-03T00:00:00Z').ToUniversalTime()
Assert-Equal 'живое в сессии задание панель не дублирует' `
    (@(Select-FirableJobs @($job) $due $startedBefore)).Count 0

$startedAfter = [DateTime]::Parse('2026-09-03T06:00:00Z').ToUniversalTime()
Assert-Equal 'задание старше процесса выполняет панель' `
    (@(Select-FirableJobs @($job) $due $startedAfter)).Count 1

Write-Host 'Файл расписания:' -ForegroundColor Cyan

$dir = Join-Path ([IO.Path]::GetTempPath()) ("agent-schedule-store-{0}" -f [guid]::NewGuid())
New-Item -ItemType Directory -Force -Path $dir | Out-Null
try {
    Assert-Equal 'пустой каталог — пустое расписание' (@(Read-ScheduleStore $dir)).Count 0
    Assert-True 'расписание записано' (Write-ScheduleStore $dir @($job))
    $back = @(Read-ScheduleStore $dir)
    Assert-Equal 'расписание прочитано обратно' $back.Count 1
    Assert-Equal 'выражение уцелело при записи и чтении' $back[0].Cron '7 * * * *'

    Set-Content -LiteralPath (Get-ScheduleStorePath $dir) -Value 'не json' -Encoding UTF8
    Assert-Equal 'битый файл не роняет панель' (@(Read-ScheduleStore $dir)).Count 0

    # Запись не удалась — функция говорит «нет» и при ErrorActionPreference = Continue, как у
    # супервизора: иначе отметка о выполнении терялась бы молча. Файл занят другим процессом —
    # Move-Item без -ErrorAction Stop падает, не доходя до catch.
    $ErrorActionPreference = 'Continue'
    $held = [IO.File]::Open((Get-ScheduleStorePath $dir), 'Open', 'ReadWrite', 'None')
    try { Assert-True 'сбой записи — не успех' (Write-ScheduleStore $dir @($job) 2>$null) $false }
    finally { $held.Dispose() }
    Assert-True 'файл освобождён — записано' (Write-ScheduleStore $dir @($job))
}
finally { if (-not (Remove-TestTempDir $dir)) { $script:failed++ } }

Write-Host 'Схлопывание одинаковых заданий:' -ForegroundColor Cyan

# Найдено на живых данных 03.09.2026: агент поддержки пересоздавал своё часовое
# задание после каждого перезапуска, и в транскрипте лежало ТРИ одинаковых. Без
# схлопывания панель поднимала бы агента трижды в час и трижды гоняла одно и то
# же.
$triple = @(
    [pscustomobject]@{ Id = 'a'; Cron = '7 * * * *'; Prompt = 'Проверь очередь'; Recurring = $true
        CreatedAt = '2026-08-31T03:20:14.204Z'; ResultText = 'r'; LastRunAt = '' },
    [pscustomobject]@{ Id = 'b'; Cron = '7 * * * *'; Prompt = 'Проверь очередь'; Recurring = $true
        CreatedAt = '2026-09-02T17:13:30.787Z'; ResultText = 'r'; LastRunAt = '' },
    [pscustomobject]@{ Id = 'c'; Cron = '7 * * * *'; Prompt = 'Проверь очередь'; Recurring = $true
        CreatedAt = '2026-09-03T00:29:19.095Z'; ResultText = 'r'; LastRunAt = '' }
)
$collapsed = @(Merge-DurableSchedule @() $triple $now)
Assert-Equal 'три копии одного задания схлопнулись в одно' $collapsed.Count 1
Assert-Equal 'осталось самое свежее' $collapsed[0].Id 'c'

# Разные задания не должны склеиваться: одинаковое время, но разная работа.
$distinct = @(
    [pscustomobject]@{ Id = 'a'; Cron = '7 * * * *'; Prompt = 'Первое'; Recurring = $true
        CreatedAt = '2026-09-02T00:00:00.000Z'; ResultText = 'r'; LastRunAt = '' },
    [pscustomobject]@{ Id = 'b'; Cron = '7 * * * *'; Prompt = 'Второе'; Recurring = $true
        CreatedAt = '2026-09-02T00:00:00.000Z'; ResultText = 'r'; LastRunAt = '' }
)
Assert-Equal 'разные задания в одно не склеиваются' (@(Merge-DurableSchedule @() $distinct $now)).Count 2

# Время последнего запуска берётся самое позднее из группы: иначе схлопывание
# выдало бы задание за никогда не запускавшееся и выполнило его немедленно.
$storedRun = @([pscustomobject]@{ Id = 'a'; Cron = '7 * * * *'; Prompt = 'Проверь очередь'
    Recurring = $true; CreatedAt = '2026-08-31T03:20:14.204Z'; ResultText = 'r'
    LastRunAt = '2026-09-03T11:07:00.000Z' })
$kept = @(Merge-DurableSchedule $storedRun $triple $now)
Assert-Equal 'время запуска пережило схлопывание' $kept[0].LastRunAt '2026-09-03T11:07:00.000Z'

Write-Host 'Чтение приращением:' -ForegroundColor Cyan

# Полный разбор транскрипта стоит 1,2 с на файле в 244 МБ, а обход идёт по всем
# агентам раз в минуту — это четыре секунды заморозки панели на каждой минуте.
# Поэтому читается только дописанное с прошлого раза.
$p = New-ScheduleTranscript @($useHourly, $resHourly)
try {
    $first = Read-TranscriptCronJobs $p
    Assert-Equal 'первое чтение находит задание' (@($first.Jobs).Count) 1
    Assert-True 'граница разбора продвинулась' ($first.Offset -gt 0)

    # Повторное чтение с той же границы не должно находить ничего: файл не рос.
    $again = Read-TranscriptCronJobs $p $first.Offset
    Assert-Equal 'повторное чтение с границы пусто' (@($again.Jobs).Count) 0

    # А сохранённое задание при этом обязано уцелеть: приращение пустое, но
    # расписание не должно от этого обнулиться.
    $kept = @(Merge-DurableSchedule $first.Jobs $again.Jobs $now 0 $again.Deletes)
    Assert-Equal 'сохранённое задание переживает пустое приращение' $kept.Count 1
}
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

# Снятие, пришедшее ПОЗЖЕ, обязано убрать давно сохранённое задание: иначе панель
# продолжала бы поднимать агента ради работы, которую он сам отменил.
$p = New-ScheduleTranscript @($useCreate, $resCreate)
try {
    $created = Read-TranscriptCronJobs $p
    $stored = @(Merge-DurableSchedule @() $created.Jobs $now)
    Assert-Equal 'задание сохранено' $stored.Count 1

    $p2 = New-ScheduleTranscript @($useCreate, $resCreate, $useDelete)
    try {
        $delta = Read-TranscriptCronJobs $p2 $created.Offset
        $after = @(Merge-DurableSchedule $stored $delta.Jobs $now 0 $delta.Deletes)
        Assert-Equal 'снятие из приращения убирает сохранённое' $after.Count 0
    }
    finally { Remove-Item -LiteralPath $p2 -Force -ErrorAction SilentlyContinue }
}
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

# Файл стал короче — значит это другой файл. Продолжать с середины чужого хуже,
# чем перечитать сначала.
$p = New-ScheduleTranscript @($useHourly, $resHourly)
try {
    $reset = Read-TranscriptCronJobs $p 999999
    Assert-Equal 'слишком большая граница сбрасывается' (@($reset.Jobs).Count) 1
}
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

# Граница живёт в том же файле, что и расписание.
$dir2 = Join-Path ([IO.Path]::GetTempPath()) ("agent-schedule-offset-{0}" -f [guid]::NewGuid())
New-Item -ItemType Directory -Force -Path $dir2 | Out-Null
try {
    Assert-Equal 'без файла граница нулевая' (Read-ScheduleScanOffset $dir2) 0
    [void](Write-ScheduleStore $dir2 @() 4242)
    Assert-Equal 'граница сохраняется и читается' (Read-ScheduleScanOffset $dir2) 4242
}
finally { if (-not (Remove-TestTempDir $dir2)) { $script:failed++ } }

Write-Host 'Сроки Codex:' -ForegroundColor Cyan

# Формы записей взяты с живого расписания художника картинок 03.09.2026.
function New-CodexAgent([string]$Json) {
    $dir = Join-Path ([IO.Path]::GetTempPath()) ("codex-due-{0}" -f [guid]::NewGuid())
    New-Item -ItemType Directory -Force -Path (Join-Path $dir 'state') | Out-Null
    if ($null -ne $Json) {
        Set-Content -LiteralPath (Join-Path $dir 'state\schedule.json') -Encoding UTF8 -Value $Json
    }
    return $dir
}

$moment = [DateTime]::Parse('2026-09-03T03:00:00Z').ToUniversalTime()

$dir = New-CodexAgent $null
try {
    Assert-True 'без файла расписания — это знание, а не незнание' (Get-CodexNextDue $dir $moment).Known
    Assert-Equal 'и срока нет' (Get-CodexNextDue $dir $moment).DueAt $null
}
finally { if (-not (Remove-TestTempDir $dir)) { $script:failed++ } }

# Берётся САМЫЙ РАННИЙ срок из всех: поднять агента надо к первому из них, а не к
# любому. Здесь разовое пробуждение раньше крона.
$dir = New-CodexAgent ('{"version":1,"crons":[{"jobId":"a","expression":"34 9 * * *","nextRunAt":"2026-09-03T06:34:00.000Z","expiresAt":"2026-09-09T05:28:34.956Z"}],' +
    '"wakeups":[{"wakeupId":"w","runAt":"2026-09-03T05:28:51.832Z"}],"locks":0}')
try {
    $due = Get-CodexNextDue $dir $moment
    Assert-Equal 'взят самый ранний срок из крона и пробуждения' ($due.DueAt.ToString('o')) '2026-09-03T05:28:51.8320000Z'
}
finally { if (-not (Remove-TestTempDir $dir)) { $script:failed++ } }

# Просроченное по TTL задание мост при подъёме просто удалит. Поднимать ради него
# агента — значит будить машину впустую, причём каждый час.
$dir = New-CodexAgent '{"version":1,"crons":[{"jobId":"a","expression":"7 * * * *","nextRunAt":"2026-09-03T03:07:00.000Z","expiresAt":"2026-09-01T00:00:00.000Z"}],"wakeups":[],"locks":0}'
try { Assert-Equal 'протухшее задание срока не даёт' (Get-CodexNextDue $dir $moment).DueAt $null }
finally { if (-not (Remove-TestTempDir $dir)) { $script:failed++ } }

# Битый файл — незнание. Считать его «расписаний нет» значило бы позволить агенту
# уснуть навсегда с живым расписанием, которое некому прочитать.
$dir = New-CodexAgent 'не json'
try { Assert-True 'битое расписание — незнание' (-not (Get-CodexNextDue $dir $moment).Known) }
finally { if (-not (Remove-TestTempDir $dir)) { $script:failed++ } }

Write-Host 'Когда поднимать Codex:' -ForegroundColor Cyan

$soon = [pscustomobject]@{ Known = $true; DueAt = [DateTime]::Parse('2026-09-03T03:10:00Z').ToUniversalTime() }
Assert-True 'до срока с запасом — ещё рано' (Test-CodexWakeDue $soon $moment 2) $false

# Поднимаем ЗАРАНЕЕ: мосту нужно время на старт, иначе задание выполнится позже
# назначенного часа.
$lead = [pscustomobject]@{ Known = $true; DueAt = [DateTime]::Parse('2026-09-03T03:01:00Z').ToUniversalTime() }
Assert-True 'за две минуты до срока — пора' (Test-CodexWakeDue $lead $moment 2) $true

$past = [pscustomobject]@{ Known = $true; DueAt = [DateTime]::Parse('2026-09-03T02:00:00Z').ToUniversalTime() }
Assert-True 'просроченный срок — тем более пора' (Test-CodexWakeDue $past $moment 2) $true

Assert-True 'без срока не поднимаем' (Test-CodexWakeDue ([pscustomobject]@{ Known = $true; DueAt = $null }) $moment 2) $false

# Незнание не должно превращаться в подъём: иначе нечитаемый файл будил бы агента
# каждую минуту.
Assert-True 'при незнании не поднимаем' (Test-CodexWakeDue ([pscustomobject]@{ Known = $false; DueAt = $moment }) $moment 2) $false

Write-Host 'Отметка о выполнении:' -ForegroundColor Cyan

# Найдено на живых данных 03.09.2026: панель трижды выполнила задания (журнал
# доставки это подтверждает), но отметка о запуске ни разу не сохранилась. Пока
# агент поднимался, он успевал ПЕРЕСОЗДАТЬ своё задание, у копии появлялся новый
# номер вызова, и отметка уходила в никуда — искали по номеру, которого в
# расписании уже нет.
#
# Цена дефекта не косметическая: без отметки задание остаётся просроченным
# навсегда. Ежедневное задание SEO после первого выполнения будило бы агента
# каждые полторы минуты до конца суток.
$runDir = Join-Path ([IO.Path]::GetTempPath()) ("schedule-run-{0}" -f [guid]::NewGuid())
New-Item -ItemType Directory -Force -Path $runDir | Out-Null
try {
    $inStore = [pscustomobject]@{ Id = 'toolu_НОВЫЙ'; Cron = '7 * * * *'; Prompt = 'Проверь очередь'
        Recurring = $true; CreatedAt = '2026-09-03T03:07:36.621Z'; ResultText = 'r'; LastRunAt = '' }
    [void](Write-ScheduleStore $runDir @($inStore) 10484278)

    # Панель держит в руках ту копию задания, которую взяла на выполнение раньше,
    # — со СТАРЫМ номером вызова.
    $inHand = [pscustomobject]@{ Id = 'toolu_СТАРЫЙ'; Cron = '7 * * * *'; Prompt = 'Проверь очередь'
        Recurring = $true; CreatedAt = '2026-09-03T02:25:26.234Z'; ResultText = 'r'; LastRunAt = '' }

    Set-ScheduleJobRun $runDir (Get-JobKey $inHand) ([DateTime]::Parse('2026-09-03T03:07:22Z'))

    $after = @(Read-ScheduleStore $runDir)
    Assert-True 'отметка ставится по сути задания, а не по номеру вызова' ([bool]$after[0].LastRunAt)

    # И граница разбора обязана уцелеть: её сброс возвращал бы полный разбор
    # транскрипта на каждом выполнении — 1,2 с заморозки панели на файле в 244 МБ.
    Assert-Equal 'граница разбора не сбрасывается' (Read-ScheduleScanOffset $runDir) 10484278
}
finally { if (-not (Remove-TestTempDir $runDir)) { $script:failed++ } }

# Ключ задания — то, ЧТО оно делает, а не каким вызовом заведено. Иначе
# пересоздание задания агентом каждый раз обнуляло бы его историю.
Assert-Equal 'ключ не зависит от номера вызова' `
    (Get-JobKey ([pscustomobject]@{ Id = 'a'; Cron = '7 * * * *'; Prompt = 'п' })) `
    (Get-JobKey ([pscustomobject]@{ Id = 'b'; Cron = '7 * * * *'; Prompt = 'п' }))
Assert-True 'разные задания — разные ключи' `
    ((Get-JobKey ([pscustomobject]@{ Cron = '7 * * * *'; Prompt = 'первое' })) -ne
     (Get-JobKey ([pscustomobject]@{ Cron = '7 * * * *'; Prompt = 'второе' })))

Write-Host 'Отложенное пробуждение:' -ForegroundColor Cyan

# Форма записи взята с живого транскрипта агента: у него
# работает цепочка «/loop 30m», которая переставляет себя на каждом ходу.
$wakeup = '{"type":"assistant","timestamp":"2026-09-03T04:00:00.000Z","message":{"content":[{"type":"tool_use","id":"toolu_W1","name":"ScheduleWakeup","input":{"delaySeconds":1800,"noop":true,"prompt":"/loop 30m проверь почту","reason":"обычный тик"}}]}}'
# Текст у следующей постановки НАМЕРЕННО другой: он у цепочки меняется от хода к
# ходу. С одинаковым текстом проверка ниже зеленела бы и без ключа — по общему
# правилу схлопывания, то есть не проверяла бы ничего.
$wakeupLater = '{"type":"assistant","timestamp":"2026-09-03T04:30:00.000Z","message":{"content":[{"type":"tool_use","id":"toolu_W2","name":"ScheduleWakeup","input":{"delaySeconds":1800,"noop":false,"prompt":"/loop 30m проверь почту — есть новое письмо","reason":"следующий тик"}}]}}'
$wakeupStop = '{"type":"assistant","timestamp":"2026-09-03T05:00:00.000Z","message":{"content":[{"type":"tool_use","id":"toolu_W3","name":"ScheduleWakeup","input":{"stop":true}}]}}'

# Часа срабатывания у такого задания нет, но момент постановки и задержка есть —
# значит точный срок вычисляется, и держать его на диске можно наравне с кроном.
# Раньше агент с таким заданием не спал вовсе.
$p = New-ScheduleTranscript @($wakeup)
try {
    $found = Read-TranscriptCronJobs $p
    Assert-Equal 'отложенное пробуждение найдено' (@($found.Jobs).Count) 1
    Assert-Equal 'срок вычислен из постановки и задержки' (@($found.Jobs)[0].DueAt) '2026-09-03T04:30:00.0000000Z'
    Assert-Equal 'текст задания сохранён' (@($found.Jobs)[0].Prompt) '/loop 30m проверь почту'
    Assert-True 'выражения у него нет' ([string](@($found.Jobs)[0].Cron) -eq '')
}
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

# Цепочка переставляет себя на КАЖДОМ ходу. Хранить по записи на ход значило бы
# копить сотни заданий и будить агента по каждому просроченному.
$p = New-ScheduleTranscript @($wakeup, $wakeupLater)
try {
    $merged = @(Merge-DurableSchedule @() (Read-TranscriptCronJobs $p).Jobs $now)
    Assert-Equal 'от цепочки остаётся ровно одно задание' $merged.Count 1
    Assert-Equal 'и это последняя постановка' $merged[0].DueAt '2026-09-03T05:00:00.0000000Z'
}
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

# Конец цепочки: агент сказал «хватит». Будить его после этого — значит
# перезапускать работу, которую он сам остановил.
$p = New-ScheduleTranscript @($wakeup, $wakeupLater, $wakeupStop)
try { Assert-Equal 'остановленная цепочка исчезает' (@((Read-TranscriptCronJobs $p).Jobs).Count) 0 }
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

# Остановка в приращении обязана убрать и давно сохранённое задание.
$stored = @([pscustomobject]@{ Id='toolu_W1'; Cron=''; DueAt='2026-09-03T04:30:00.0000000Z'
    Prompt='/loop'; Recurring=$false; CreatedAt='2026-09-03T04:00:00.000Z'; ResultText=''; LastRunAt='' })
$p = New-ScheduleTranscript @($wakeupStop)
try {
    $delta = Read-TranscriptCronJobs $p
    Assert-Equal 'остановка убирает сохранённую цепочку' `
        (@(Merge-DurableSchedule $stored $delta.Jobs $now 0 $delta.Deletes)).Count 0
}
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

# Запись без задержки разобрать нечем — срок из неё не вычислить.
$noDelay = '{"type":"assistant","timestamp":"2026-09-03T04:00:00.000Z","message":{"content":[{"type":"tool_use","id":"toolu_W9","name":"ScheduleWakeup","input":{"noop":true}}]}}'
$p = New-ScheduleTranscript @($noDelay)
try { Assert-Equal 'без задержки задания не возникает' (@((Read-TranscriptCronJobs $p).Jobs).Count) 0 }
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

Write-Host 'Когда выполнять отложенное пробуждение:' -ForegroundColor Cyan

$soonJob = [pscustomobject]@{ Id='w'; Cron=''; DueAt='2026-09-03T12:30:00.0000000Z'; Prompt='p'
    Recurring=$false; CreatedAt='2026-09-03T12:00:00.000Z'; ResultText=''; LastRunAt='' }
$pastJob = [pscustomobject]@{ Id='w'; Cron=''; DueAt='2026-09-03T11:00:00.0000000Z'; Prompt='p'
    Recurring=$false; CreatedAt='2026-09-03T10:30:00.000Z'; ResultText=''; LastRunAt='' }

Assert-True 'срок не наступил — не выполняем' (Test-WakeupDue $soonJob $now) $false
Assert-True 'срок прошёл — выполняем' (Test-WakeupDue $pastJob $now) $true

# Через общий отбор: крон-задания там решаются вердиктом node, отложенные — сами
# по себе. Пустая карта вердиктов не должна мешать отложенному сработать.
Assert-Equal 'отложенное выполняется без вердикта node' (@(Select-FirableJobs @($pastJob) @{} $null $now)).Count 1
Assert-Equal 'и не выполняется до срока' (@(Select-FirableJobs @($soonJob) @{} $null $now)).Count 0

# Живой агент ведёт свою цепочку сам — панель не должна лезть.
$startedBefore = [DateTime]::Parse('2026-09-03T09:00:00Z').ToUniversalTime()
Assert-Equal 'у живого агента цепочку не трогаем' (@(Select-FirableJobs @($pastJob) @{} $startedBefore $now)).Count 0

Write-Host ''
if ($failed -gt 0) {
    Write-Host ("ПРОВАЛЕНО: {0}, пройдено: {1}" -f $failed, $passed) -ForegroundColor Red
    exit 1
}
Write-Host ("Все проверки пройдены: {0}" -f $passed) -ForegroundColor Green
exit 0
