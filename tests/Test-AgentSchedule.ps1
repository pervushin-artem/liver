# Долговечное расписание на стороне супервизора Windows — исполнением, а не чтением.
#
# Решения о копии расписания Claude (разбор транскрипта, слияние, сроки, отбор, отметка о
# выполнении) принимает ядро: console-core/durable-schedule.mjs, команды sweep и mark. Здесь
# проверяется, что супервизор зовёт его настоящим node и верно понимает ответ:
#   - золотые наборы tests/fixtures/schedule-golden/<случай>/ (их же сверяет
#     tests/test-schedule-golden.mjs): транскрипт и файлы агента -> panel-schedule.json и
#     задания к доставке — поле в поле, кириллица в тексте задания цела;
#   - ядро не ответило — в обходе ничего не выполняется, в журнале одна строка;
#   - отметка о выполнении — по сути задания, граница разбора цела; файл занят — «не записано»;
# и сроки Codex, которые супервизор читает сам.
. (Join-Path $PSScriptRoot 'helpers\StrictCommands.ps1')
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path $PSScriptRoot -Parent
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
Set-PanelLanguageOverride 'ru'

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

function Read-Utf8Json([string]$Path) { return ([IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8) | ConvertFrom-Json) }

# Окружение обхода: супервизор держит его в launch-all.ps1; здесь — настоящая команда ядра и
# заглушки того, что видно только живому супервизору (процессы, транскрипт, журнал).
$durableScheduleCli = Join-Path $repoRoot 'console-core\durable-schedule.mjs'
$script:schedulePending = @{}
$script:scheduleUnmarked = @{}
$script:supervisorProblems = @{}
$script:logged = @()
$script:transcripts = @{}
$script:starts = @{}
function Test-RowAlive($Row) { return ([int]$Row.ProcessId -gt 0) }
function Get-AgentTranscriptPath([string]$Dir) { return $script:transcripts[$Dir] }
function Get-ScheduleProcessStart($Row) { return $script:starts[[string]$Row.Dir] }
function Write-SupervisorLog([string]$Text) { $script:logged += $Text }
function Write-SupervisorProblem([string]$Topic, [string]$Key, [hashtable]$Params = @{}) {
    if ($script:supervisorProblems[$Topic] -eq $Key) { return $false }
    $script:supervisorProblems[$Topic] = $Key
    Write-SupervisorLog (Get-PanelText $Key $Params -Lang 'ru')
    return $true
}
function Clear-SupervisorProblem([string]$Topic) { $script:supervisorProblems.Remove($Topic) }
function Confirm-ConsoleInputDone([string]$Dir, [string]$Key) { }   # квитанций в этих проверках нет

$root = Join-Path ([IO.Path]::GetTempPath()) ("agent-schedule-{0}" -f [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $root | Out-Null
try {
    Write-Host 'Золотые наборы расписания (транскрипт -> panel-schedule.json и задания к доставке):' -ForegroundColor Cyan
    $fields = @('Id', 'Cron', 'DueAt', 'Prompt', 'Recurring', 'CreatedAt', 'ResultText', 'LastRunAt', 'Origin')
    foreach ($case in @(Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'fixtures\schedule-golden') -Directory | Sort-Object Name)) {
        $name = $case.Name
        $spec = Read-Utf8Json (Join-Path $case.FullName 'case.json')
        $expected = Read-Utf8Json (Join-Path $case.FullName 'expected.json')
        $dir = Join-Path $root $name
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
        $files = Join-Path $case.FullName 'files'
        if (Test-Path -LiteralPath $files) { Get-ChildItem -LiteralPath $files -File | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $dir } }
        # Граница разбора — в байтах файла с переводами строк LF (как пишет Claude Code), какими бы
        # их ни сделала выгрузка репозитория.
        $transcript = Join-Path $root "$name.jsonl"
        $text = [IO.File]::ReadAllText((Join-Path $case.FullName 'transcript.jsonl'), [Text.Encoding]::UTF8).Replace("`r`n", "`n")
        [IO.File]::WriteAllText($transcript, $text, (New-Object Text.UTF8Encoding $false))
        $script:transcripts[$dir] = $transcript
        $script:starts[$dir] = @{ Known = $true; At = $spec.processStart }
        $script:schedulePending = @{}
        $script:scheduleTimeZone = [string]$spec.timeZone
        $processId = $(if ($spec.processStart) { 4242 } else { 0 })
        $row = [pscustomobject]@{ Kind = 'claude'; Бот = $name; Dir = $dir; ProcessId = $processId }

        $notice = Invoke-ScheduleSweep @($row) ([DateTime]::Parse([string]$spec.now).ToUniversalTime())

        $want = @($expected.firable)
        Assert-Equal "$name`: к доставке столько, сколько в наборе" $script:schedulePending.Count $want.Count
        foreach ($job in $want) {
            $item = $script:schedulePending[('{0}|{1}' -f $dir, $job.id)]
            Assert-True "$name`: $($job.id) — к доставке" ([bool]$item)
            if (-not $item) { continue }
            Assert-Equal "$name`: $($job.id) — текст для консоли" $item.Job.Text $job.text
            Assert-Equal "$name`: $($job.id) — ключ отметки" $item.Job.Key $job.key
            Assert-Equal "$name`: $($job.id) — повторяемость" $item.Job.Recurring $job.recurring
            Assert-Equal "$name`: $($job.id) — срок пробуждения" $item.Job.DueAt $job.dueAt
        }
        Assert-True "$name`: о найденном сказано в строке уведомлений, и только о нём" ($notice -like "*$name*") ($want.Count -gt 0)

        $store = Read-Utf8Json (Join-Path $dir 'panel-schedule.json')
        Assert-Equal "$name`: граница разбора" $store.scanOffset $expected.store.scanOffset
        $got = @($store.jobs)
        $wantJobs = @($expected.store.jobs)
        Assert-Equal "$name`: заданий в копии" $got.Count $wantJobs.Count
        for ($i = 0; $i -lt [math]::Min($got.Count, $wantJobs.Count); $i++) {
            foreach ($field in $fields) {
                Assert-Equal "$name`: копия, задание $($wantJobs[$i].Id), $field" ([string]$got[$i].$field) ([string]$wantJobs[$i].$field)
            }
        }
        Assert-Equal "$name`: журнал молчит" $script:logged.Count 0
    }

    Write-Host 'Время старта живого процесса не прочитать:' -ForegroundColor Cyan
    # Задание могло уже жить у агента в памяти: выдать его — значит выполнить дважды.
    $dir = Join-Path $root 'unknown-start'
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $script:transcripts[$dir] = Join-Path $root 'fresh-transcript.jsonl'
    $script:starts[$dir] = @{ Known = $false; At = $null }
    $script:schedulePending = @{}
    [void](Invoke-ScheduleSweep @([pscustomobject]@{ Kind = 'claude'; Бот = 'u'; Dir = $dir; ProcessId = 77 }) ([DateTime]::Parse('2026-09-03T12:00:00Z').ToUniversalTime()))
    Assert-Equal 'задание не выдано' $script:schedulePending.Count 0
    Assert-Equal 'а копия обновлена' (@((Read-Utf8Json (Join-Path $dir 'panel-schedule.json')).jobs)).Count 2

    Write-Host 'Ядро не ответило:' -ForegroundColor Cyan
    $realCli = $durableScheduleCli
    $durableScheduleCli = Join-Path $root 'нет-такого.mjs'
    $script:schedulePending = @{}
    $script:logged = @()
    $sweepRow = [pscustomobject]@{ Kind = 'claude'; Бот = 'u'; Dir = $dir; ProcessId = 0 }
    $script:starts[$dir] = @{ Known = $true; At = $null }
    $first = Invoke-ScheduleSweep @($sweepRow)
    $second = Invoke-ScheduleSweep @($sweepRow)
    Assert-Equal 'ничего не выполняется' $script:schedulePending.Count 0
    Assert-True 'и не объявляется' (-not $first -and -not $second)
    Assert-Equal 'в журнале одна строка на два обхода' $script:logged.Count 1
    $durableScheduleCli = $realCli
    [void](Invoke-ScheduleSweep @($sweepRow) ([DateTime]::Parse('2026-09-03T12:00:00Z').ToUniversalTime()))
    Assert-True 'ответило — тема журнала снята' (-not $script:supervisorProblems.ContainsKey('schedule-core'))
    Assert-Equal 'и задания снова выдаются' $script:schedulePending.Count 2

    Write-Host 'Без агентов Claude ядро не зовётся:' -ForegroundColor Cyan
    $durableScheduleCli = Join-Path $root 'нет-такого.mjs'
    $script:logged = @()
    [void](Invoke-ScheduleSweep @([pscustomobject]@{ Kind = 'nobody'; Бот = 'x'; Dir = $dir; ProcessId = 0 }))
    Assert-Equal 'журнал молчит' $script:logged.Count 0
    $durableScheduleCli = $realCli

    Write-Host 'Отметка о выполнении:' -ForegroundColor Cyan
    # Найдено на живых данных 03.09.2026: пока агент поднимался, он успевал ПЕРЕСОЗДАТЬ своё
    # задание, номер вызова менялся, и отметка, искавшая по номеру, уходила в никуда — задание
    # оставалось вечно просроченным. Ключ — суть задания (key из ответа обхода).
    $storePath = Get-ScheduleStorePath $dir
    $offsetBefore = (Read-Utf8Json $storePath).scanOffset
    $hourly = @($script:schedulePending.Values | Where-Object { -not $_.Job.DueAt })[0]
    Assert-True 'отметка записана' (Set-ScheduleJobRun $dir $hourly.Job.Key ([DateTime]::Parse('2026-09-03T12:07:30Z')))
    $marked = @((Read-Utf8Json $storePath).jobs | Where-Object { $_.Cron -eq '7 * * * *' })[0]
    Assert-Equal 'отметка — по сути задания' $marked.LastRunAt '2026-09-03T12:07:30.0000000Z'
    Assert-Equal 'граница разбора цела' (Read-Utf8Json $storePath).scanOffset $offsetBefore
    # У всех отложенных пробуждений ключ один: отметка с номером ложится только на своё звено цепочки.
    $wakeKey = @($script:schedulePending.Values | Where-Object { $_.Job.DueAt })[0].Job.Key
    Assert-True 'отметка чужого звена записана' (Set-ScheduleJobRun $dir $wakeKey ([DateTime]::Parse('2026-09-03T12:08:00Z')) 'toolu_ДРУГОЕ')
    $wake = @((Read-Utf8Json $storePath).jobs | Where-Object { $_.DueAt })[0]
    Assert-Equal 'и звено с другим номером не тронула' $wake.LastRunAt ''
    [void](Set-ScheduleJobRun $dir $wakeKey ([DateTime]::Parse('2026-09-03T12:08:00Z')) ([string]$wake.Id))
    Assert-Equal 'своё звено — отмечено' (@((Read-Utf8Json $storePath).jobs | Where-Object { $_.DueAt })[0].LastRunAt) '2026-09-03T12:08:00.0000000Z'
    # Файл занят другим процессом — «не записано», и супервизор повторит отметку обходом.
    $held = [IO.File]::Open($storePath, 'Open', 'ReadWrite', 'None')
    try { Assert-True 'файл занят — не записано' (Set-ScheduleJobRun $dir $hourly.Job.Key (Get-Date)) $false }
    finally { $held.Dispose() }
    $durableScheduleCli = Join-Path $root 'нет-такого.mjs'
    Assert-True 'ядро не ответило — не записано' (Set-ScheduleJobRun $dir $hourly.Job.Key (Get-Date)) $false
    $durableScheduleCli = $realCli
    # Копия испорчена к моменту отметки: отложена вслух, отметка ждёт, пока обход заведёт копию заново.
    $script:logged = @()
    [IO.File]::WriteAllText($storePath, '{')
    $script:scheduleUnmarked = @{ 'x' = @{ Dir = $dir; JobKey = $hourly.Job.Key; At = [DateTime]::Parse('2026-09-03T12:07:30Z'); Id = '' } }
    Repair-ScheduleRunMarks
    Assert-Equal 'копия испорчена — отметка помнится' $script:scheduleUnmarked.Count 1
    Assert-True 'в журнале — куда отложена' ($script:logged.Count -eq 1 -and $script:logged[0] -like '*.corrupt-*')
    [IO.File]::WriteAllText($storePath, (ConvertTo-Json @{ version = 1; scanOffset = 0; jobs = @() }))
    Repair-ScheduleRunMarks
    Assert-Equal 'копия заведена — отметка снята' $script:scheduleUnmarked.Count 0
}
finally { if (-not (Remove-TestTempDir $root)) { $script:failed++ } }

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

Write-Host ''
if ($failed -gt 0) {
    Write-Host ("ПРОВАЛЕНО: {0}, пройдено: {1}" -f $failed, $passed) -ForegroundColor Red
    exit 1
}
Write-Host ("Все проверки пройдены: {0}" -f $passed) -ForegroundColor Green
exit 0
