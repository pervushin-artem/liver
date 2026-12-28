# Долговечное расписание Claude-агентов (директива оператора 03.09.2026).
#
# Задача. Задания, которые агент Claude ставит себе сам (CronCreate,
# ScheduleWakeup), живут ТОЛЬКО в памяти сессии: «nothing is written to disk, and
# the job is gone when Claude exits». Поэтому любой перезапуск агента их стирает
# — молча. Замер 03.09.2026 на живом флоте: у SEO 19 заведённых заданий и ноль
# живых, у поддержки 11 и ноль. Работа по расписанию у оператора уже какое-то
# время не выполнялась, и никто об этом не сообщал.
#
# Решение. Панель ведёт собственную копию расписания на диске, восстанавливает её
# из транскрипта и сама поднимает агента к нужному часу. Тогда задание переживает
# и перезапуск, и сон.
#
# Почему копия снимается с транскрипта, а не заводится агентом отдельно: так
# работает УЖЕ существующий флот. Требовать от каждого агента писать расписание в
# новый файл значило бы, что до переучивания всех агентов чинить нечего.
#
# Здесь только функции и никаких действий: модуль подключается тестом.

# Сколько живёт повторяющееся задание. Срок взят не с потолка: ровно так ведёт
# себя сам Claude Code («Recurring tasks auto-expire after 7 days»). Копия обязана
# истекать так же, иначе панель воскрешала бы задание, о котором оператор забыл
# полгода назад. Активное расписание при этом не теряется: работающий агент
# заводит задание заново, и отсчёт начинается сначала.
$script:scheduleExpireDays = 7

$script:scheduleCreateTools = @('CronCreate')
$script:scheduleDeleteTools = @('CronDelete')
$script:scheduleWakeupTools = @('ScheduleWakeup')
# Метка конца цепочки. Живёт в одном месте, потому что её ставит разбор
# транскрипта, а читает слияние: разъехавшись, они молча перестали бы снимать
# остановленную цепочку — и панель будила бы агента ради работы, которую он сам
# прекратил.
$script:scheduleWakeupStopMark = 'wakeup:stop'

function Get-ScheduleStorePath([string]$AgentDir) {
    if (-not $AgentDir) { return '' }
    return (Join-Path $AgentDir 'panel-schedule.json')
}

function Read-ScheduleStore([string]$AgentDir) {
    $path = Get-ScheduleStorePath $AgentDir
    if (-not $path -or -not (Test-Path -LiteralPath $path)) { return @() }
    try {
        $raw = Get-Content -LiteralPath $path -Raw -Encoding UTF8
        if (-not $raw.Trim()) { return @() }
        return @(($raw | ConvertFrom-Json).jobs)
    }
    catch { return @() }
}

# Докуда транскрипт уже разобран. Хранится рядом с расписанием, потому что смысл
# имеет только вместе с ним: границу без заданий (или задания без границы)
# восстановить нельзя, а рассинхронизация этих двух дала бы либо потерянные
# задания, либо повторный разбор всего файла.
function Read-ScheduleScanOffset([string]$AgentDir) {
    $path = Get-ScheduleStorePath $AgentDir
    if (-not $path -or -not (Test-Path -LiteralPath $path)) { return [long]0 }
    try {
        $raw = Get-Content -LiteralPath $path -Raw -Encoding UTF8
        if (-not $raw.Trim()) { return [long]0 }
        return [long](($raw | ConvertFrom-Json).scanOffset)
    }
    catch { return [long]0 }
}

function Write-ScheduleStore([string]$AgentDir, $Jobs, [long]$ScanOffset = 0) {
    $path = Get-ScheduleStorePath $AgentDir
    if (-not $path) { return $false }
    $tmp = ''
    try {
        $payload = [pscustomobject]@{ version = 1; scanOffset = [long]$ScanOffset; jobs = @($Jobs) }
        # Через временный файл: панель пишет этот файл в цикле, и обрыв на
        # середине записи оставил бы расписание нечитаемым, то есть тихо
        # отменил бы все задания агента.
        # -ErrorAction Stop: без него сбой записи у супервизора (ErrorActionPreference
        # по умолчанию — Continue) не доходит до catch, и функция сообщала бы успех.
        $tmp = "$path.tmp"
        $payload | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $tmp -Encoding UTF8 -ErrorAction Stop
        Move-Item -LiteralPath $tmp -Destination $path -Force -ErrorAction Stop
        return $true
    }
    catch {
        # Вызывающий сообщает о сбое (ps.log.schedule_store_failed); недописанное — убрать.
        if ($tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
        return $false
    }
}

# Восстановление расписания из транскрипта.
#
# Разбирается JSON, а не ищется подстрока: слово «CronCreate» попадает в
# транскрипт и когда агент просто читал описание инструмента (проверено на живом
# транскрипте в 244 МБ — упоминаний полно, настоящих заданий ноль).
#
# Связка удаления с созданием выведена из настоящих записей, а не угадана:
#   assistant -> tool_use   { id: "toolu_…", name: "CronCreate",
#                             input: { cron, prompt, recurring } }
#   user      -> tool_result{ tool_use_id: "toolu_…",
#                             content: "Scheduled one-shot task 2c6ed0f3 (…)" }
#   assistant -> tool_use   { name: "CronDelete", input: { id: "2c6ed0f3" } }
# Идентификатор задания живёт только в ТЕКСТЕ ответа, поэтому удаление ищется
# вхождением этого идентификатора в сохранённый текст. Так связка переживёт
# изменение формулировки ответа — а разбор фразы «Scheduled one-shot task» по
# шаблону сломался бы от смены одного слова, причём молча.
# Читается ПРИРАЩЕНИЕ, а не файл целиком. Полный разбор стоит 1,2 с на
# транскрипте в 244 МБ, а обход идёт по всем агентам раз в минуту — это четыре
# секунды заморозки панели на каждой минуте, то есть пульт, которым нельзя
# пользоваться. С приращением стоимость равна объёму дописанного.
#
# $FromOffset — сколько байт уже разобрано в прошлый раз. Если файл стал короче
# (сессия сменилась, файл заменён), отсчёт начинается сначала: продолжать с
# середины чужого файла хуже, чем перечитать.
function Read-TranscriptCronJobs([string]$Path, [long]$FromOffset = 0) {
    if (-not $Path -or -not (Test-Path -LiteralPath $Path)) {
        return [pscustomobject]@{ Known = $false; Jobs = @(); Deletes = @(); Offset = 0 }
    }

    $pending = @{}      # tool_use id -> задание, ждущее ответа с идентификатором
    $jobs = [ordered]@{} # tool_use id -> задание
    $deletes = @()      # идентификаторы, снятые в этом приращении
    $offset = [long]$FromOffset
    $safeOffset = [long]$FromOffset

    try {
        $length = (Get-Item -LiteralPath $Path).Length
        if ($offset -gt $length) { $offset = 0; $safeOffset = 0 }

        $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
        try {
            [void]$stream.Seek($offset, [IO.SeekOrigin]::Begin)
            $reader = New-Object IO.StreamReader($stream, [Text.Encoding]::UTF8)
            while ($null -ne ($line = $reader.ReadLine())) {
                # Граница «всё разобрано целиком» отмечается ДО разбора текущей
                # строки, то есть по итогам предыдущих. Иначе строка, создавшая
                # ожидание ответа, сама оказалась бы уже за границей, и её вызов
                # при следующем чтении не перечитался бы — связь «задание — его
                # снятие» терялась бы молча.
                if ($pending.Count -eq 0) { $safeOffset = $offset }
                # Длина в БАЙТАХ, а не в символах: транскрипт русскоязычный, и
                # смещение по символам увело бы следующее чтение в середину буквы.
                $offset += [Text.Encoding]::UTF8.GetByteCount($line) + 1
            # Предварительный отсев: разбирать JSON у каждой строки транскрипта в
            # сотни мегабайт незачем. Но отсеивать ТОЛЬКО по слову «Cron» нельзя —
            # ответ инструмента его не содержит («Scheduled one-shot task 2c6ed0f3
            # (17 4 29 2 *)»), а идентификатор задания живёт именно в нём. Поэтому
            # пока есть вызов, ждущий ответа, пропускаем и строки с его номером.
            $interesting = ($line.IndexOf('Cron', [StringComparison]::Ordinal) -ge 0 -or
                $line.IndexOf('ScheduleWakeup', [StringComparison]::Ordinal) -ge 0)
            if (-not $interesting -and $pending.Count -gt 0) {
                foreach ($waitingId in @($pending.Keys)) {
                    if ($line.IndexOf($waitingId, [StringComparison]::Ordinal) -ge 0) { $interesting = $true; break }
                }
            }
            if (-not $interesting) { continue }
            try { $record = $line | ConvertFrom-Json } catch { continue }
            $content = @($record.message.content)
            if (-not $content) { continue }

            foreach ($part in $content) {
                if ($part.type -eq 'tool_use' -and $script:scheduleCreateTools -contains [string]$part.name) {
                    $pending[[string]$part.id] = [pscustomobject]@{
                        Id         = [string]$part.id
                        Cron       = [string]$part.input.cron
                        DueAt      = ''
                        Prompt     = [string]$part.input.prompt
                        Recurring  = $(if ($null -eq $part.input.recurring) { $true } else { [bool]$part.input.recurring })
                        CreatedAt  = [string]$record.timestamp
                        ResultText = ''
                        LastRunAt  = ''
                    }
                    continue
                }

                # Отложенное пробуждение — «разбуди меня через N секунд». Часа
                # срабатывания у него нет, но есть момент постановки и величина
                # задержки, а значит точный срок вычисляется — и его можно
                # держать на диске наравне с обычным расписанием.
                #
                # Это снимает последнее исключение из режима сна: раньше агент с
                # таким заданием не спал вовсе, потому что задание жило только в
                # памяти сессии и гибло вместе с ней.
                if ($part.type -eq 'tool_use' -and $script:scheduleWakeupTools -contains [string]$part.name) {
                    # Признак конца цепочки: дальше будить незачем.
                    if ($part.input.stop) {
                        foreach ($key in @($jobs.Keys)) {
                            if ($jobs[$key].DueAt) { $jobs.Remove($key) }
                        }
                        $deletes += $script:scheduleWakeupStopMark
                        continue
                    }
                    if (-not $part.input.delaySeconds) { continue }
                    if (-not $record.timestamp) { continue }
                    try { $placedAt = ([DateTime]$record.timestamp).ToUniversalTime() } catch { continue }

                    $jobs[[string]$part.id] = [pscustomobject]@{
                        Id         = [string]$part.id
                        Cron       = ''
                        DueAt      = ($placedAt.AddSeconds([double]$part.input.delaySeconds).ToString('o'))
                        Prompt     = [string]$part.input.prompt
                        Recurring  = $false
                        CreatedAt  = [string]$record.timestamp
                        ResultText = ''
                        LastRunAt  = ''
                    }
                    continue
                }

                if ($part.type -eq 'tool_use' -and $script:scheduleDeleteTools -contains [string]$part.name) {
                    $victim = [string]$part.input.id
                    if (-not $victim) { continue }
                    # Снятое задание могло быть заведено в ПРОШЛОМ приращении и
                    # лежать уже в сохранённом расписании, поэтому снятия
                    # возвращаются наружу списком, а не только вычёркиваются здесь.
                    $deletes += $victim
                    foreach ($key in @($jobs.Keys)) {
                        if ([string]$jobs[$key].ResultText -like "*$victim*") { $jobs.Remove($key) }
                    }
                    continue
                }

                if ($part.type -eq 'tool_result') {
                    $useId = [string]$part.tool_use_id
                    if (-not $useId -or -not $pending.ContainsKey($useId)) { continue }
                    $job = $pending[$useId]
                    $pending.Remove($useId)
                    $text = $part.content
                    if ($text -isnot [string]) { $text = ($text | ConvertTo-Json -Depth 4 -Compress) }
                    $job.ResultText = [string]$text
                    $jobs[$useId] = $job
                }
            }
            }
            # Последняя строка тоже засчитывается, если после неё ничего не ждёт.
            if ($pending.Count -eq 0) { $safeOffset = $offset }
        }
        finally { $stream.Dispose() }
    }
    catch { return [pscustomobject]@{ Known = $false; Jobs = @(); Deletes = @(); Offset = [long]$FromOffset } }

    # Предел отката. Ответ приходит следующей строкой за вызовом, то есть в
    # пределах килобайтов. Если после «повисшего» вызова дописано уже больше
    # мегабайта, ответа не будет никогда (агента оборвало между вызовом и
    # ответом), и держать границу на нём нельзя: приращение росло бы без конца и
    # вернулось бы к полному разбору файла, ради ухода от которого всё и делалось.
    # Такой вызов принимаем как настоящее задание — потерять его хуже, чем
    # лишиться возможности сопоставить будущее снятие.
    if ($pending.Count -gt 0 -and ($offset - $safeOffset) -gt 1MB) {
        foreach ($leftover in $pending.Values) { $jobs[$leftover.Id] = $leftover }
        $safeOffset = $offset
    }

    # Возвращаем безопасную границу, а не конец файла: если последний вызов ещё
    # ждёт ответа, следующее чтение обязано начаться раньше и прочитать пару
    # заново — иначе идентификатор задания потеряется, и снять его будет нечем.
    return [pscustomobject]@{ Known = $true; Jobs = @($jobs.Values); Deletes = @($deletes); Offset = $safeOffset }
}

# Слияние найденного в транскрипте с уже сохранённым. Сохранённое ценно ровно
# одним полем — временем последнего срабатывания: без него панель повторяла бы
# задание при каждом своём перезапуске.
# $Found — ПРИРАЩЕНИЕ (новые задания из дописанной части транскрипта), а не
# полный список: чтение идёт с последней разобранной позиции. Поэтому сохранённые
# задания не выбрасываются из-за того, что их нет в приращении, — они и не могут
# там быть.
# $Origins — номер вызова -> строка происхождения (Read-ScheduleOrigins): задание заведено,
# когда рядом писали не владельцы (console-core\schedule-origin.mjs).
function Merge-DurableSchedule($Stored, $Found, $Now, [int]$ExpireDays = 0, $Deletes = @(), $Origins = @{}) {
    if ($ExpireDays -le 0) { $ExpireDays = $script:scheduleExpireDays }
    if ($null -eq $Origins) { $Origins = @{} }

    $combined = [ordered]@{}
    foreach ($job in @($Stored)) { if ($job.Id) { $combined[[string]$job.Id] = $job } }

    # Снятия из приращения применяются и к сохранённым: задание могло быть
    # заведено неделю назад, а снято только что.
    foreach ($victim in @($Deletes)) {
        if (-not $victim) { continue }
        # Конец цепочки отложенных пробуждений снимается не по идентификатору:
        # у такого задания нет ответа инструмента, а значит нет и текста, по
        # которому ищутся снятия крон-заданий. Признак здесь один на весь вид.
        if ($victim -eq $script:scheduleWakeupStopMark) {
            foreach ($key in @($combined.Keys)) {
                if ([string]$combined[$key].DueAt) { $combined.Remove($key) }
            }
            continue
        }
        foreach ($key in @($combined.Keys)) {
            if ([string]$combined[$key].ResultText -like "*$victim*") { $combined.Remove($key) }
        }
    }

    # История запусков хранится по сути задания, а не по номеру вызова: иначе
    # пересоздание задания агентом обнуляло бы её каждый раз.
    $lastRuns = @{}
    foreach ($job in @($Stored)) {
        $storedKey = Get-JobKey $job
        if ([string]$job.LastRunAt -gt [string]$lastRuns[$storedKey]) { $lastRuns[$storedKey] = [string]$job.LastRunAt }
    }
    foreach ($job in @($Found)) { $combined[[string]$job.Id] = $job }

    $merged = @()
    foreach ($job in @($combined.Values)) {
        $lastRun = [string]$lastRuns[(Get-JobKey $job)]

        $expired = $false
        if ($job.CreatedAt) {
            try { $expired = (([DateTime]$job.CreatedAt).ToUniversalTime().AddDays($ExpireDays) -lt $Now) }
            catch { $expired = $false }
        }
        if ($expired) { continue }

        # Одноразовое задание после срабатывания больше не наше дело.
        if (-not $job.Recurring -and $lastRun) { continue }

        $origin = [string]$job.Origin
        if ($Origins.ContainsKey([string]$job.Id)) { $origin = [string]$Origins[[string]$job.Id] }
        $merged += [pscustomobject]@{
            Id         = [string]$job.Id
            Cron       = [string]$job.Cron
            DueAt      = [string]$job.DueAt
            Prompt     = [string]$job.Prompt
            Recurring  = [bool]$job.Recurring
            CreatedAt  = [string]$job.CreatedAt
            ResultText = [string]$job.ResultText
            LastRunAt  = $lastRun
            Origin     = $origin
        }
    }

    # Схлопывание одинаковых. Агент пересоздаёт своё задание после каждого
    # перезапуска, и в транскрипте копится по копии на каждый раз — у агента
    # поддержки на 03.09.2026 накопилось ТРИ одинаковых часовых задания за три
    # дня. Без схлопывания панель выполняла бы его трижды в час: три подъёма
    # агента и три одинаковых прогона вместо одного.
    #
    # Одинаковым считается совпадение выражения и текста: именно это определяет,
    # что задание сделает. Из группы остаётся самое свежее (у него позже истекает
    # срок), а время последнего запуска берётся самое позднее из всей группы —
    # иначе схлопывание тут же выполнило бы задание заново.
    $groups = @{}
    foreach ($job in $merged) {
        $key = Get-JobKey $job
        if (-not $groups.ContainsKey($key)) { $groups[$key] = @() }
        $groups[$key] += $job
    }

    $unique = @()
    foreach ($key in $groups.Keys) {
        $group = @($groups[$key] | Sort-Object -Property CreatedAt)
        $winner = $group[-1]
        foreach ($job in $group) {
            if ([string]$job.LastRunAt -gt [string]$winner.LastRunAt) { $winner.LastRunAt = $job.LastRunAt }
        }
        # Пометка — самой свежей копии, даже пустая: задание, пересозданное по просьбе
        # владельца вне окна чужих сообщений, пометку снимает (так же в durable-schedule.mjs).
        $unique += $winner
    }
    return @($unique)
}

# От какого момента искать следующий срок: от последнего срабатывания, а при его
# отсутствии — от создания задания.
# Что делает задание — вот его тождество. Номер вызова (`toolu_…`) тождеством НЕ
# является: агент пересоздаёт своё задание после каждого перезапуска, и номер
# меняется, хотя работа та же.
#
# Найдено на живых данных 03.09.2026: панель трижды выполнила задания, а отметка
# о запуске ни разу не сохранилась — её искали по номеру, которого в расписании
# уже не было. Без отметки задание остаётся вечно просроченным: ежедневное
# задание SEO после первого выполнения будило бы агента каждые полторы минуты до
# конца суток.
#
# Один и тот же ключ используется и для схлопывания копий, и для отметки о
# выполнении — чтобы эти два места не могли разъехаться в понимании того, что
# считать «тем же самым заданием».
function Get-JobKey($Job) {
    # У отложенного пробуждения тождество одно на агента: это одна цепочка,
    # которую агент переставляет на каждом ходу. Различать её копии по тексту
    # значило бы копить в расписании по записи на каждый ход — сотни штук.
    if ([string]$Job.DueAt) { return 'отложенное-пробуждение' }
    return ('{0}||{1}' -f [string]$Job.Cron, [string]$Job.Prompt)
}

# Отметка о срабатывании ставится в момент ОТПРАВКИ задания, а не после ответа
# агента: иначе задание, на которое агент отвечает долго, ушло бы повторно на
# следующем обходе.
#
# Ищем по сути задания, а не по номеру вызова: пока агент поднимался, он успевал
# пересоздать своё задание, номер менялся, и отметка уходила в никуда — так и
# случилось на живых данных 03.09.2026, трижды подряд. И граница разбора обязана
# уцелеть: её сброс возвращал бы полный разбор транскрипта на каждом выполнении.
function Set-ScheduleJobRun([string]$Dir, [string]$JobKey, $Now) {
    $jobs = @(Read-ScheduleStore $Dir)
    $offset = Read-ScheduleScanOffset $Dir
    foreach ($job in $jobs) {
        if ((Get-JobKey $job) -eq $JobKey) { $job.LastRunAt = $Now.ToUniversalTime().ToString('o') }
    }
    return (Write-ScheduleStore $Dir $jobs $offset)
}

# Пометки происхождения своих расписаний агента: их пишет хук PreToolUse
# (console-core\schedule-origin.mjs) в schedule-origin.json рядом с состоянием агента.
function Read-ScheduleOrigins([string]$AgentDir) {
    $map = @{}
    if (-not $AgentDir) { return $map }
    $path = Join-Path $AgentDir 'schedule-origin.json'
    if (-not (Test-Path -LiteralPath $path)) { return $map }
    try {
        foreach ($entry in @((Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json).entries)) {
            if ($entry -and [string]$entry.id -and [string]$entry.note) { $map[[string]$entry.id] = [string]$entry.note }
        }
    }
    catch { }
    return $map
}

# Текст, который панель наберёт агенту: с пометкой происхождения, если она есть, одной
# строкой (как jobPrompt в console-core\durable-schedule.mjs).
function Get-ScheduleJobPrompt($Job) {
    if ([string]$Job.Origin) { return ('{0} {1}' -f [string]$Job.Origin, [string]$Job.Prompt) }
    return [string]$Job.Prompt
}

function Get-JobAfterMoment($Job) {
    if ([string]$Job.LastRunAt) { return [string]$Job.LastRunAt }
    return [string]$Job.CreatedAt
}

# Задание, заведённое ПОСЛЕ старта текущего процесса агента, живо у него в
# памяти, и он выполнит его сам. Панель обязана такое пропустить, иначе задание
# сработает дважды.
function Test-JobHandledInSession($Job, $ProcessStart) {
    if (-not $ProcessStart) { return $false }
    if (-not $Job.CreatedAt) { return $false }
    try { return ((([DateTime]$Job.CreatedAt).ToUniversalTime()) -ge $ProcessStart) }
    catch { return $false }
}

# Что панель берётся выполнить сама.
#
# $DueMap — ответ schedule-due.mjs: идентификатор задания -> @{ Due; Error }.
# Задание без ответа или с ошибкой НЕ выполняется: молчание про кривое выражение
# хуже несработавшего задания, потому что выглядит нормальной работой.
# У отложенного пробуждения срок абсолютный и лежит прямо в задании — разбор
# cron-выражения ему не нужен.
function Test-WakeupDue($Job, $Now) {
    if (-not [string]$Job.DueAt) { return $false }
    try { return ((([DateTime]$Job.DueAt).ToUniversalTime()) -le $Now) }
    catch { return $false }
}

function Select-FirableJobs($Jobs, $DueMap, $ProcessStart, $Now) {
    $fire = @()
    foreach ($job in @($Jobs)) {
        if ([string]$job.DueAt) {
            if (-not (Test-WakeupDue $job $Now)) { continue }
        }
        else {
            $verdict = $DueMap[[string]$job.Id]
            if (-not $verdict -or -not $verdict.Due) { continue }
        }
        if (Test-JobHandledInSession $job $ProcessStart) { continue }
        $fire += $job
    }
    return @($fire)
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
