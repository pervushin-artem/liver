# Проверка разбора транскрипта исполнением, а не чтением.
#
# Каждый случай — это реальная форма записи из .jsonl живой сессии. Тест обязан
# краснеть по существу: если убрать ветку про tool_use, «работает» превратится в
# «простаивает» на длинном инструменте — ровно тот дефект, который ловил оператор.
. (Join-Path $PSScriptRoot 'helpers\StrictCommands.ps1')
. (Join-Path (Split-Path $PSScriptRoot -Parent) 'panel\agent-activity.ps1')
. (Join-Path (Split-Path $PSScriptRoot -Parent) 'panel\agent-status.ps1')
# Тексты проверяются по-русски: язык панели закреплён, а не взят из settings.json машины.
Set-PanelLanguageOverride 'ru'

$failed = 0
$passed = 0

function New-Transcript([string[]]$Records) {
    $path = Join-Path ([IO.Path]::GetTempPath()) ("agent-console-test-{0}.jsonl" -f [guid]::NewGuid())
    [IO.File]::WriteAllText($path, (($Records -join "`n") + "`n"), (New-Object Text.UTF8Encoding $false))
    return $path
}

function Assert-Activity([string]$Name, [string[]]$Records, [bool]$Busy, [bool]$Stalled, [string]$Kind) {
    $path = New-Transcript $Records
    try {
        $activity = Get-TranscriptActivity $path
        $okBusy = ([bool]$activity.Busy -eq $Busy)
        $okStall = (([string]$activity.Stall -ne '') -eq $Stalled)
        $okKind = $(if ($PSBoundParameters.ContainsKey('Kind')) { [string]$activity.StallKind -eq $Kind } else { $true })
        if ($okBusy -and $okStall -and $okKind) {
            $script:passed++
            Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green
        }
        else {
            $script:failed++
            Write-Host ("  ПРОВАЛ {0}: ждали Busy={1} Stall={2} Kind='{3}', получили Busy={4} Stall='{5}' Kind='{6}'" -f
                $Name, $Busy, $Stalled, $Kind, $activity.Busy, $activity.Stall, $activity.StallKind) -ForegroundColor Red
        }
    }
    finally { Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue }
}

$toolUse   = '{"type":"assistant","timestamp":"2026-08-07T10:00:00.000Z","message":{"content":[{"type":"tool_use","name":"Bash"}]}}'
$textOnly  = '{"type":"assistant","timestamp":"2026-08-07T10:00:01.000Z","message":{"content":[{"type":"text","text":"Готово."}]}}'
$thinking  = '{"type":"assistant","timestamp":"2026-08-07T10:00:02.000Z","message":{"content":[{"type":"thinking"},{"type":"text","text":"Итог."}]}}'
$toolRes   = '{"type":"user","timestamp":"2026-08-07T10:00:03.000Z","message":{"content":[{"type":"tool_result"}]}}'
$apiError  = '{"type":"assistant","timestamp":"2026-08-07T10:00:04.000Z","isApiErrorMessage":true,"message":{"content":[{"type":"text","text":"API Error: Connection closed mid-response."}]}}'
$system    = '{"type":"system","timestamp":"2026-08-07T10:00:05.000Z","isMeta":false}'
# Формы ниже сняты с живых транскриптов (11.08.2026): различает их поле error, а не текст.
$authExpired = '{"type":"assistant","timestamp":"2026-08-11T00:05:00.000Z","error":"authentication_failed","isApiErrorMessage":true,"message":{"content":[{"type":"text","text":"Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue."}]}}'
$authLogin   = '{"type":"assistant","timestamp":"2026-08-11T00:06:00.000Z","error":"authentication_failed","isApiErrorMessage":true,"message":{"content":[{"type":"text","text":"Please run /login · API Error: 403 Request not allowed"}]}}'
$authOrg     = '{"type":"assistant","timestamp":"2026-08-11T00:07:00.000Z","error":"oauth_org_not_allowed","isApiErrorMessage":true,"message":{"content":[{"type":"text","text":"API Error: 403"}]}}'
$rateLimit   = '{"type":"assistant","timestamp":"2026-08-11T00:08:00.000Z","error":"rate_limit","isApiErrorMessage":true,"apiErrorStatus":429,"message":{"content":[{"type":"text","text":"API Error: 429"}]}}'
$serverErr   = '{"type":"assistant","timestamp":"2026-08-11T00:09:00.000Z","error":"server_error","isApiErrorMessage":true,"message":{"content":[{"type":"text","text":"API Error: 529 Overloaded"}]}}'
$snapshot  = '{"type":"file-history-snapshot"}'
$mode      = '{"type":"permission-mode"}'
$queued    = '{"type":"queue-operation","timestamp":"2026-08-07T10:00:06.000Z"}'
$userText  = '{"type":"user","timestamp":"2026-08-07T10:00:07.000Z","message":{"content":"Сделай отчёт."}}'

Write-Host 'Разбор транскрипта:' -ForegroundColor Cyan
# Главный случай оператора: pytest идёт минутами, файл не растёт — это РАБОТА.
Assert-Activity 'инструмент запущен, результата ещё нет -> работает' @($textOnly, $toolUse) $true $false
Assert-Activity 'ход закрыт текстом -> простаивает'                  @($toolUse, $toolRes, $textOnly) $false $false
Assert-Activity 'размышление с текстом -> простаивает'               @($thinking) $false $false
Assert-Activity 'результат инструмента отдан, ждём модель -> работает' @($toolUse, $toolRes) $true $false
Assert-Activity 'сообщение оператора без ответа -> работает'          @($textOnly, $userText) $true $false
Assert-Activity 'сообщение в очереди: ход закрыт -> простаивает'      @($textOnly, $queued) $false $false
Assert-Activity 'сообщение в очереди: инструмент идёт -> работает'    @($toolUse, $queued) $true $false

Write-Host 'Обрыв API:' -ForegroundColor Cyan
Assert-Activity 'обрыв последней записью -> сбой'                     @($toolUse, $apiError) $false $true
# Служебные записи после обрыва не означают, что агент что-то сделал.
Assert-Activity 'обрыв + служебные записи после -> всё ещё сбой'      @($apiError, $system, $snapshot, $mode) $false $true
# А вот содержательная запись после обрыва означает, что он уже продолжил.
Assert-Activity 'обрыв, затем разбудили -> не сбой, работает'         @($apiError, $userText) $true $false
Assert-Activity 'обрыв, затем агент ответил -> не сбой, простаивает'  @($apiError, $userText, $textOnly) $false $false
Assert-Activity 'обрыв в прошлом, сверху новый ход -> не сбой'        @($apiError, $userText, $toolUse, $toolRes, $textOnly) $false $false

Write-Host 'Вид обрыва (будить или звать оператора):' -ForegroundColor Cyan
# Инцидент 08-11.08.2026: панель будила разлогиненную сессию 32 653 раза за трое суток.
# Пробуждение при слетевшей авторизации не может помочь — нужен вход в аккаунт руками.
Assert-Activity 'истёк токен -> сбой вида auth'      @($toolUse, $authExpired) $false $true 'auth'
Assert-Activity 'просят /login -> сбой вида auth'    @($toolUse, $authLogin)   $false $true 'auth'
Assert-Activity 'организация без доступа -> auth'    @($toolUse, $authOrg)     $false $true 'auth'
# А эти проходят сами и будить осмысленно — иначе агент простоит зря до прихода оператора.
Assert-Activity 'лимит запросов -> сбой вида transient'   @($toolUse, $rateLimit) $false $true 'transient'
Assert-Activity 'перегрузка сервера -> сбой вида transient' @($toolUse, $serverErr) $false $true 'transient'
# Неизвестный код трактуем мягко: лучше разбудить впустую, чем оставить стоять.
Assert-Activity 'обрыв без кода ошибки -> transient'  @($toolUse, $apiError) $false $true 'transient'
Assert-Activity 'ожил после разлогина -> вида нет'    @($authExpired, $userText, $textOnly) $false $false ''

Write-Host 'Края:' -ForegroundColor Cyan
Assert-Activity 'пустой транскрипт -> простаивает'                    @() $false $false
Assert-Activity 'битая строка не роняет разбор'                       @($toolUse, '{не json') $true $false
Assert-Activity 'только служебные записи -> простаивает'              @($system, $snapshot, $mode) $false $false

Write-Host 'Служебные записи обвязки (жалоба оператора 02.09.2026):' -ForegroundColor Cyan
# Оператор: «панель пишет «работает», открываю консоль — работы нет; вчера было три
# таких, хотя я агентами неделю не пользовался».
#
# Причина найдена в живых транскриптах: обвязка Claude Code дописывает записи, которых
# в прежнем ЧЁРНОМ списке служебных типов не было — `bridge-session` (метаданные моста
# «продолжить с другого устройства»; обновляются САМИ, без участия агента), `atis-latch`,
# `ai-title` (автозаголовок сессии), `cost-state` (учёт токенов). Любая из них последней
# записью означала «ход не закрыт» → вечное «работает» у простаивающего агента. Отсюда и
# «неделю не пользовался, а статус работает»: `bridge-session` дописывается сама.
$bridge    = '{"type":"bridge-session","bridgeSessionId":"cse_x","lastSequenceNum":0,"sessionId":"s"}'
$atis      = '{"type":"atis-latch","atis":"","sessionId":"s"}'
$aiTitle   = '{"type":"ai-title","aiTitle":"Telegram-бот","sessionId":"s"}'
$costState = '{"type":"cost-state","totalCostUSD":0.1,"sessionId":"s"}'
Assert-Activity 'метаданные моста после ответа -> простаивает'        @($textOnly, $bridge) $false $false
Assert-Activity 'atis-latch после ответа -> простаивает'              @($textOnly, $atis) $false $false
Assert-Activity 'автозаголовок после ответа -> простаивает'           @($textOnly, $aiTitle) $false $false
Assert-Activity 'учёт стоимости после ответа -> простаивает'          @($textOnly, $costState) $false $false
# ГЛАВНЫЙ замок — на КЛАСС, а не на четыре найденных имени. Прежний чёрный список
# пропускал каждый новый служебный тип, который добавляет очередное обновление Claude
# Code; именно так эти четыре и накопились. Содержательные типы теперь перечислены БЕЛЫМ
# списком, поэтому неизвестная запись не выдаётся за работу.
$future = '{"type":"тип-которого-ещё-нет","sessionId":"s"}'
Assert-Activity 'НЕИЗВЕСТНЫЙ служебный тип -> простаивает'            @($textOnly, $future) $false $false
Assert-Activity 'обрыв + новые служебные записи -> всё ещё сбой'      @($apiError, $bridge, $atis, $costState) $false $true
# Обратная сторона замка: содержательные типы обязаны по-прежнему означать работу, иначе
# «починка» превратила бы панель в вечное «простаивает» — ошибку дороже: такого агента усыпили бы
# посреди хода.
Assert-Activity 'служебные, но сверху ход оператора -> работает'      @($bridge, $atis, $userText) $true $false
Assert-Activity 'служебные, но сверху tool_use -> работает'           @($bridge, $aiTitle, $toolUse) $true $false

Write-Host 'Золотой набор — те же ответы, что у Node (tests\test-claude-shared-facts.mjs):' -ForegroundColor Cyan
$golden = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'fixtures\supervisor-parity\transcript-activity.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
# Строки случая: {line, repeat} — повтор, {{pad:N}} — N знаков «x», {{deep:N}} — массив вложенности N.
function Expand-GoldenText([string]$Text) {
    $Text = [regex]::Replace($Text, '\{\{pad:(\d+)\}\}', { param($m) 'x' * [int]$m.Groups[1].Value })
    return [regex]::Replace($Text, '\{\{deep:(\d+)\}\}', { param($m) ('[' * [int]$m.Groups[1].Value) + (']' * [int]$m.Groups[1].Value) })
}
function Expand-GoldenLines($Items) {
    $text = New-Object Text.StringBuilder
    foreach ($item in @($Items)) {
        $line = Expand-GoldenText $(if ($item -is [string]) { $item } else { [string]$item.line })
        for ($i = 0; $i -lt $(if ($item -is [string]) { 1 } else { [int]$item.repeat }); $i++) { [void]$text.Append($line).Append("`n") }
    }
    return $text.ToString()
}
function Assert-Golden([string]$Name, [string]$Path, $Expect) {
    $activity = Get-TranscriptActivity $Path
    $last = Get-TranscriptLastMessageTime $Path
    $wantLast = $(if ($Expect.lastMessage) { [string]$Expect.lastMessage } else { 'время файла' })
    $gotLast = $(if ($last -eq (Get-Item -LiteralPath $Path).LastWriteTime) { 'время файла' } else { $last.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ', [Globalization.CultureInfo]::InvariantCulture) })
    $got = '{0}|{1}|{2}|{3}' -f [bool]$activity.Busy, [string]$activity.Stall, [string]$activity.StallKind, $gotLast
    $want = '{0}|{1}|{2}|{3}' -f [bool]$Expect.busy, [string]$Expect.stall, [string]$Expect.kind, $wantLast
    if ($got -eq $want) { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}: ждали {1}, получили {2}" -f $Name, $want, $got) -ForegroundColor Red }
}
foreach ($case in @($golden.cases)) {
    $path = New-Transcript @()
    try {
        [IO.File]::WriteAllText($path, (Expand-GoldenLines $case.lines))
        Assert-Golden $case.name $path $case.expect
    }
    finally { Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue }
}
foreach ($case in @($golden.growth)) {
    $path = New-Transcript @()
    [IO.File]::WriteAllText($path, '')
    try {
        $step = 0
        foreach ($item in @($case.steps)) {
            $step++
            # Именно $null: массив из одной пустой строки в условии — «ложь».
            if ($null -ne $item.write) { [IO.File]::WriteAllText($path, (Expand-GoldenLines $item.write)) }
            elseif ($null -ne $item.append) { [IO.File]::AppendAllText($path, (Expand-GoldenLines $item.append)) }
            else { [IO.File]::AppendAllText($path, (Expand-GoldenText ([string]$item.raw))) }
            Assert-Golden ('{0}, шаг {1}' -f $case.name, $step) $path $item.expect
        }
    }
    finally { Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue }
}

Write-Host 'Читается только дописанное:' -ForegroundColor Cyan
function Assert-That([string]$Name, [bool]$Ok, [string]$Detail = '') {
    if ($Ok) { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0} {1}" -f $Name, $Detail) -ForegroundColor Red }
}
$realRead = ${function:Read-TranscriptPart}
$script:readBytes = [long]0
function Read-TranscriptPart($Stream, [long]$From, [long]$To) { $script:readBytes += ($To - $From); return , (& $realRead $Stream $From $To) }
$path = New-Transcript @($toolUse)
try {
    [IO.File]::AppendAllText($path, (Expand-GoldenLines @([pscustomobject]@{ line = '{"type":"cost-state","x":"{{pad:1000}}"}'; repeat = 3000 })) + $textOnly + "`n")
    $null = Get-TranscriptActivity $path
    Assert-That 'первый раз — хвост, а не весь файл' ($script:readBytes -gt 0 -and $script:readBytes -lt 300000) $script:readBytes
    $script:readBytes = 0
    $null = Get-TranscriptActivity $path
    $null = Get-TranscriptLastMessageTime $path
    Assert-That 'не менялся — не читается, занятость и время — из одного ответа' ($script:readBytes -eq 0) $script:readBytes
    [IO.File]::AppendAllText($path, $userText + "`n")
    $busy = (Get-TranscriptActivity $path).Busy
    Assert-That 'вырос — читается дописанное' ($busy -and $script:readBytes -gt 0 -and $script:readBytes -lt 1000) $script:readBytes
    # Занят другой программой: прежнее время, а не время файла, и оно не запоминается как новое.
    $before = Get-TranscriptLastMessageTime $path
    [IO.File]::AppendAllText($path, ($textOnly -replace '2026-08-07', '2026-08-09') + "`n")
    $lock = [IO.File]::Open($path, 'Open', 'ReadWrite', 'None')
    try { Assert-That 'файл занят — прежнее время последнего сообщения' ((Get-TranscriptLastMessageTime $path) -eq $before) }
    finally { $lock.Dispose() }
    Assert-That 'освободился — новое' ((Get-TranscriptLastMessageTime $path).ToUniversalTime().ToString('yyyy-MM-dd') -eq '2026-08-09')
}
finally {
    Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
    Set-Item function:Read-TranscriptPart $realRead
}

# --- Цена агента в памяти (запрос оператора 02.09.2026) -----------------------
#
# Оператор спросил, сколько панель и агенты едят ресурсов и можно ли поднять 100
# агентов. Замер показал: агент стоит ~720 МБ и простаивающий стоит столько же,
# сколько работающий. Панель теперь показывает эту цену построчно, и вот проверки
# на сам подсчёт.

function New-ProcById([object[]]$Procs) {
    $byId = @{}
    foreach ($p in $Procs) {
        $byId[[int]$p.Id] = [pscustomobject]@{
            ProcessId       = [int]$p.Id
            ParentProcessId = [int]$p.Parent
            WorkingSetSize  = [long]($p.Mb * 1MB)
            Name            = 'test.exe'
        }
    }
    return $byId
}

function Assert-Memory([string]$Name, $ById, [int[]]$Roots, [int]$Expected) {
    $index = Get-ProcessChildIndex $ById
    $actual = Get-AgentTreeMemoryMb $ById $index $Roots
    if ($actual -eq $Expected) {
        $script:passed++
        Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green
    }
    else {
        $script:failed++
        Write-Host ("  ПРОВАЛ {0}: ждали {1} МБ, получили {2} МБ" -f $Name, $Expected, $actual) -ForegroundColor Red
    }
}

# Форма живого агента с машины оператора: вкладка терминала -> launcher powershell
# -> claude.exe -> bun.exe плагина канала -> bun.exe server.ts. Настоящая масса
# лежит на третьем и четвёртом уровне, поэтому обход обязан идти вглубь.
$fleet = New-ProcById @(
    @{ Id = 100; Parent = 1;   Mb = 76 },   # launcher powershell
    @{ Id = 200; Parent = 100; Mb = 400 },  # claude.exe
    @{ Id = 300; Parent = 200; Mb = 20 },   # bun.exe — плагин канала
    @{ Id = 400; Parent = 300; Mb = 105 },  # bun.exe server.ts — внук
    @{ Id = 900; Parent = 1;   Mb = 999 }   # чужой процесс: в сумму попасть не должен
)

# Главная проверка. Дефект «сложить только корень» занизил бы цену агента с 601 до
# 76 МБ — в девять раз, — и панель показывала бы, что флот почти ничего не ест.
Assert-Memory 'дерево целиком, а не только корень' $fleet @(100) 601
Assert-Memory 'внук в глубине дерева учтён'        $fleet @(300) 125
Assert-Memory 'чужая ветка в сумму не попадает'    $fleet @(200) 525

# У строки агента бывает несколько сессий сразу, и их деревья пересекаются:
# 100 — предок 200, поэтому оба корня накрывают одни и те же процессы.
Assert-Memory 'пересекающиеся деревья не удваиваются' $fleet @(100, 200) 601

Assert-Memory 'мёртвый номер процесса -> 0' $fleet @(999999) 0
Assert-Memory 'нулевой номер -> 0'          $fleet @(0) 0
Assert-Memory 'пустой список корней -> 0'   $fleet @() 0

# Windows переиспользует номера процессов, и связь «родитель» может замкнуться.
# Без набора посещённых обход здесь висит вечно, а панель — единственный пульт
# оператора над флотом. Гоняем в отдельном процессе с ограничением по времени:
# зависание обязано стать красным тестом, а не остановить весь прогон.
$cyclePath = Join-Path (Split-Path $PSScriptRoot -Parent) 'panel\agent-activity.ps1'
$cycleJob = Start-Job -ScriptBlock {
    param($ModulePath)
    . $ModulePath
    $byId = @{}
    foreach ($pair in @(@(500, 600), @(600, 500))) {
        $byId[[int]$pair[0]] = [pscustomobject]@{
            ProcessId = [int]$pair[0]; ParentProcessId = [int]$pair[1]
            WorkingSetSize = [long](10 * 1MB); Name = 'test.exe'
        }
    }
    Get-AgentTreeMemoryMb $byId (Get-ProcessChildIndex $byId) @(500)
} -ArgumentList $cyclePath

if (Wait-Job $cycleJob -Timeout 30) {
    $cycleResult = Receive-Job $cycleJob
    if ([int]$cycleResult -eq 20) {
        $passed++
        Write-Host '  OK   петля в родительских связях не зацикливает обход' -ForegroundColor Green
    }
    else {
        $failed++
        Write-Host ("  ПРОВАЛ петля: ждали 20 МБ, получили {0}" -f $cycleResult) -ForegroundColor Red
    }
}
else {
    $failed++
    Write-Host '  ПРОВАЛ петля: обход завис (30 с) — потерян набор посещённых' -ForegroundColor Red
}
Remove-Job $cycleJob -Force -ErrorAction SilentlyContinue

# --- Вывод цены в панели ------------------------------------------------------

function Assert-Text([string]$Name, [string]$Actual, [string]$Expected) {
    if ($Actual -eq $Expected) {
        $script:passed++
        Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green
    }
    else {
        $script:failed++
        Write-Host ("  ПРОВАЛ {0}: ждали '{1}', получили '{2}'" -f $Name, $Expected, $Actual) -ForegroundColor Red
    }
}

function Assert-Contains([string]$Name, [string]$Actual, [string]$Needle, [bool]$Expected = $true) {
    $hit = $Actual.Contains($Needle)
    if ($hit -eq $Expected) {
        $script:passed++
        Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green
    }
    else {
        $script:failed++
        Write-Host ("  ПРОВАЛ {0}: '{1}' {2} в '{3}'" -f $Name, $Needle,
            $(if ($Expected) { 'не найдено' } else { 'найдено, а не должно' }), $Actual) -ForegroundColor Red
    }
}

# Ноль в ячейке читался бы как «агент есть и бесплатен» — у закрытого агента
# должен стоять прочерк, как в остальных колонках.
Assert-Text 'закрытый агент -> прочерк' (Format-AgentMemory ([pscustomobject]@{ ПамятьМб = 0 })) '-'
Assert-Text 'сотни мегабайт'            (Format-AgentMemory ([pscustomobject]@{ ПамятьМб = 666 })) '666 МБ'
Assert-Contains 'больше гигабайта — в ГБ' (Format-AgentMemory ([pscustomobject]@{ ПамятьМб = 1536 })) 'ГБ'

# Арифметика «влезет ещё». Замер оператора 02.09.2026: 10 агентов держали 7,2 ГБ,
# свободно было 14 ГБ из 31,8 ГБ. За вычетом резерва в 6 ГБ на браузер, среду и
# прогон гейта остаётся 8 ГБ, по 0,703 ГБ на агента — это 11 штук.
$fleetText = Get-FleetMemoryText 7200 14.0 31.8 10
Assert-Contains 'оценка запаса посчитана от среднего' $fleetText 'ещё ~11'

# Свободной памяти меньше резерва — запас нулевой, а не отрицательный.
Assert-Contains 'нет запаса -> ноль, а не минус' (Get-FleetMemoryText 7200 3.0 31.8 10) 'ещё ~0'

# Ни одного поднятого агента — среднего не из чего вывести. Показать оценку здесь
# значило бы выдумать её; строка обязана остаться без обещания.
Assert-Contains 'без поднятых агентов оценки нет' (Get-FleetMemoryText 0 20.0 31.8 0) 'влезет' $false

# --- Корни дерева агента ------------------------------------------------------
#
# Ошибка «подняться на уровень вверх без разбора» приписала бы каждому агенту
# общий Windows Terminal — один процесс на весь флот, чей вес размножился бы по
# всем строкам. Поэтому родитель включается только по точному совпадению пути
# launcher-скрипта этого агента.
$launcherPath = 'C:\panel\agents\claude\bot-one\launch.ps1'
$withParents = @{}
foreach ($p in @(
    @{ Id = 10; Parent = 1;  Mb = 200; Cmd = 'C:\WINDOWS\explorer.exe' },
    @{ Id = 11; Parent = 10; Mb = 76;  Cmd = ('powershell.exe -NoProfile -File "{0}"' -f $launcherPath) },
    @{ Id = 12; Parent = 11; Mb = 400; Cmd = 'claude.exe' },
    @{ Id = 20; Parent = 10; Mb = 300; Cmd = 'C:\WindowsTerminal.exe' },
    @{ Id = 21; Parent = 20; Mb = 400; Cmd = 'claude.exe' },
    @{ Id = 30; Parent = 10; Mb = 40;  Cmd = 'node.exe C:\panel\console-host\start.mjs --kind claude --agent bot-two' },
    @{ Id = 31; Parent = 30; Mb = 76;  Cmd = 'powershell.exe -NoProfile -File "C:\panel\agents\claude\bot-two\launch.ps1"' },
    @{ Id = 32; Parent = 31; Mb = 400; Cmd = 'claude.exe' }
)) {
    $withParents[[int]$p.Id] = [pscustomobject]@{
        ProcessId = [int]$p.Id; ParentProcessId = [int]$p.Parent
        WorkingSetSize = [long]($p.Mb * 1MB); Name = 'test.exe'; CommandLine = [string]$p.Cmd
    }
}

$rootsWithLauncher = Get-AgentRootProcessIds $withParents @(12) $launcherPath
Assert-Text 'launcher агента попадает в корни' (($rootsWithLauncher | Sort-Object) -join ',') '11,12'

# Родитель — общий терминал, а не launcher: его вес принадлежит всему флоту сразу
# и приписывать его одному агенту нельзя.
$rootsShared = Get-AgentRootProcessIds $withParents @(21) $launcherPath
Assert-Text 'общий терминал в корни НЕ попадает' (($rootsShared | Sort-Object) -join ',') '21'

# Держатель консоли внутри Liver держит ровно одного агента — он тоже в корнях, но только
# над launcher этого агента и только по пути держателя.
$holderPath = 'C:\panel\console-host\start.mjs'
Assert-Text 'держатель консоли агента попадает в корни' `
    ((Get-AgentRootProcessIds $withParents @(32) 'C:\panel\agents\claude\bot-two\launch.ps1' $holderPath | Sort-Object) -join ',') '30,31,32'
Assert-Text 'без пути держателя — только launcher' `
    ((Get-AgentRootProcessIds $withParents @(32) 'C:\panel\agents\claude\bot-two\launch.ps1' | Sort-Object) -join ',') '31,32'
Assert-Text 'общий explorer над launcher держателем не считается' `
    ((Get-AgentRootProcessIds $withParents @(12) $launcherPath $holderPath | Sort-Object) -join ',') '11,12'

Assert-Text 'без пути launcher берётся только сам процесс' `
    ((Get-AgentRootProcessIds $withParents @(12) '' | Sort-Object) -join ',') '12'

# И сквозная проверка: с launcher цена агента 476 МБ, без него — 400 МБ.
$idx = Get-ProcessChildIndex $withParents
Assert-Memory 'цена агента включает его launcher' $withParents @(11, 12) 476

# --- Ширины колонок под окно --------------------------------------------------
#
# Колонка «Память» сделала строку шире 120 знаков, и «Действие» обрезалось до
# «[Остановить…» (скриншот оператора 02.09.2026). Правка чисел под сегодняшнее
# окно вернула бы тот же дефект на следующей колонке, поэтому ширины считаются.

function Assert-Widths([string]$Name, [int]$Console, [scriptblock]$Check) {
    $w = Get-DashboardColumnWidths $Console
    # Сумма ровно та же, что складывает строку в Show-InteractiveDashboard:
    # девять полей, восемь пробелов между ними и знак под курсор.
    $used = 1 + 8 + $w.Провайдер + $w.Бот + $w.Роль + $w.Модель + $w.Статус + $w.PID + $w.Память + $w.Действие
    if (& $Check $w $used) {
        $script:passed++
        Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green
    }
    else {
        $script:failed++
        Write-Host ("  ПРОВАЛ {0}: при окне {1} занято {2}, Бот={3} Роль={4}" -f $Name, $Console, $used, $w.Бот, $w.Роль) -ForegroundColor Red
    }
}

# Главная проверка: строка обязана помещаться в окно. Именно это и сломалось.
Assert-Widths 'в окне 120 строка помещается' 120 { param($w, $used) $used -le 120 }
Assert-Widths 'в узком окне 100 помещается'  100 { param($w, $used) $used -le 100 }
Assert-Widths 'в широком окне 200 помещается' 200 { param($w, $used) $used -le 200 }

# «Действие» не ужимается никогда: «[Остановить]» — 12 знаков, и обрезанная
# команда читается как сломанная панель.
Assert-Widths 'колонка действия не ужимается' 100 { param($w, $used) $w.Действие -eq 14 }
Assert-Widths 'память не ужимается'           100 { param($w, $used) $w.Память -eq 8 }

# Имя бота — то, по чему оператор ищет строку; сначала ужимается роль.
Assert-Widths 'сначала ужимается роль, не имя' 120 { param($w, $used) $w.Бот -eq 27 -and $w.Роль -lt 25 }

# Ни одна колонка не должна схлопнуться в ноль даже в очень узком окне.
Assert-Widths 'в окне 60 колонки не схлопываются' 60 { param($w, $used) $w.Бот -ge 14 -and $w.Роль -ge 10 }

# В широком окне ужимать нечего — обе колонки во всю ширину.
Assert-Widths 'широкое окно: обе колонки полные' 200 { param($w, $used) $w.Бот -eq 27 -and $w.Роль -eq 25 }

Write-Host ''
if ($failed -gt 0) {
    Write-Host ("ПРОВАЛЕНО: {0}, пройдено: {1}" -f $failed, $passed) -ForegroundColor Red
    exit 1
}
Write-Host ("Все проверки пройдены: {0}" -f $passed) -ForegroundColor Green
exit 0
