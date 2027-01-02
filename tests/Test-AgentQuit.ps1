# Остановка флота с пределом времени (panel/agent-quit.ps1) — исполнением, на настоящих
# процессах-заглушках.
#
# «Разложить по проектам» шлёт службе quit agents и ждёт ответа: без предела времени два агента
# посреди хода откатили бы весь переезд. Здесь: свободные гасятся сразу, «занятый» Codex (просьба
# прервать ход) ждётся общим пределом и снимается, упрямый (процесс не завершается) назван с
# причиной — и всё это за ограниченное время. Плюс метка переезда (Get-MoveHold) — тот же файл,
# что пишет console-core/panel-stop-mark.mjs: по ней супервизор не встаёт посреди переезда. Дальше
# — с настоящими Stop-AgentFromRow и Get-ProcessSnapshot из launch-all.ps1: WMI остановке не
# нужен, и без его ответа процессы сняты, и с детьми (снимок Toolhelp), а не подтверждённое снятие
# дерева — отказ, даже когда корень вышел; номер вышедшего агента, доставшийся другому процессу,
# не считается агентом.
. (Join-Path $PSScriptRoot 'helpers\StrictCommands.ps1')
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\ChildText.ps1')   # Wait-ChildText: ответ дочернего процесса
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
$panelDir = Join-Path (Split-Path $PSScriptRoot -Parent) 'panel'
Set-PanelLanguageOverride 'ru'

$failed = 0
$passed = 0
function Assert-True([string]$Name, [bool]$Condition, [string]$Details = '') {
    if ($Condition) { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}{1}" -f $Name, $(if ($Details) { ": $Details" } else { '' })) -ForegroundColor Red }
}

# Заглушка агента — процесс, который живёт, пока его не снимут.
function Start-FakeAgent { return (Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-Command', 'Start-Sleep -Seconds 120') -WindowStyle Hidden -PassThru) }
function New-FakeRow([string]$Name, [string]$Kind, $Process) { [pscustomobject]@{ Бот = $Name; Kind = $Kind; ProcessId = $Process.Id; Dir = '' } }

# Подмены пульта: Claude снимает вызывающий (Stop-AgentTrees); Codex только получает просьбу (выйдет
# сам или нет); «упрямый» не гасится ничем.
function Write-SupervisorProblem { return $false }
function Clear-SupervisorProblem { }
$script:calls = @()
$script:exitOnRequest = @{}
$script:stubborn = @{}
$script:intents = @()
function Set-AgentOperatorIntent($Row, [bool]$Stopped) { $script:intents += [string]$Row.Бот; if (-not $Stopped) { $script:lateStops.Remove([string]$Row.Key) } }
function Stop-AgentFromRow($Row, [switch]$Drain, [switch]$NoWait, [switch]$Kill) {
    $script:calls += ('{0}:{1}' -f $Row.Бот, $(if ($Kill) { 'kill' } elseif ($NoWait) { 'ask' } else { 'stop' }))
    if ($script:stubborn[$Row.Бот]) { return }
    if ($Row.Kind -eq 'codex' -and -not $Kill) {
        if ($script:exitOnRequest[$Row.Бот]) { Stop-Process -Id $Row.ProcessId -Force -ErrorAction SilentlyContinue }
        return 'pending'
    }
    return 'tree'
}

$procs = @()
try {
    Write-Host 'Остановка с пределом времени:' -ForegroundColor Cyan
    $procs = @(1..7 | ForEach-Object { Start-FakeAgent })
    $rows = @(
        (New-FakeRow 'Один' 'claude' $procs[0]), (New-FakeRow 'Два' 'claude' $procs[1]), (New-FakeRow 'Три' 'secretary' $procs[2]),
        (New-FakeRow 'Четыре' 'claude' $procs[3]), (New-FakeRow 'Пять' 'codex' $procs[4]),
        (New-FakeRow 'Разработчик' 'codex' $procs[5]), (New-FakeRow 'Упрямый' 'claude' $procs[6]))
    $script:exitOnRequest = @{ 'Пять' = $true }   # свободный Codex выходит по просьбе сразу
    $script:stubborn = @{ 'Упрямый' = $true }     # процесс не завершается ничем
    $progress = @()
    $began = Get-Date
    $result = Stop-AgentRowsBounded $rows -GraceSeconds 2 -VerifySeconds 1 -OnProgress { param($Done, $Total, $Waiting) $script:progress += ,@($Done, $Total, (@($Waiting) -join ',')) }
    $elapsed = ((Get-Date) - $began).TotalSeconds
    Assert-True 'ответ за ограниченное время (занятый Codex не держит ни остальных, ни итог)' ($elapsed -lt 15) ("{0:N1} с" -f $elapsed)
    Assert-True 'остановлены все, кого можно' ((@($result.Stopped) -join ',') -eq 'Один,Два,Три,Четыре,Пять,Разработчик') (@($result.Stopped) -join ',')
    Assert-True 'упрямый назван с причиной' (@($result.Failed).Count -eq 1 -and $result.Failed[0].Name -eq 'Упрямый' -and $result.Failed[0].Reason -match "процесс $($procs[6].Id) не завершился") ($result.Failed | Out-String)
    Assert-True 'занятый Codex: сначала просьба прервать ход, по пределу — деревом' (($script:calls -contains 'Разработчик:ask') -and ($script:calls -contains 'Разработчик:kill') -and -not ($script:calls -contains 'Пять:kill')) ($script:calls -join ' ')
    Assert-True 'каждому — одна просьба сразу, без ожидания по одному' (@($script:calls | Where-Object { $_ -like '*:ask' }).Count -eq 7)
    $mid = @($progress | Where-Object { $_[1] -eq 7 -and $_[2] -match 'Разработчик' })
    Assert-True 'ход виден: сколько остановлено из скольких и кого ждём' ($mid.Count -gt 0) (($progress | ForEach-Object { $_ -join '/' }) -join ' ')
    $text = Format-StopRowsResult $result
    Assert-True 'текст ответа: кто остановлен, кто нет и почему' ($text -match 'Остановлены: Один, Два' -and $text -match 'Не остановились: Упрямый \(процесс \d+ не завершился\)') $text
    Assert-True 'все остановлены — «Остановил N.»' ((Format-StopRowsResult ([pscustomobject]@{ Stopped = @('a', 'b'); Failed = @() })) -eq 'Остановил 2.')

    Assert-True 'остановка человеком отмечена у каждого' (($script:intents -join ',') -eq 'Один,Два,Три,Четыре,Пять,Разработчик,Упрямый') ($script:intents -join ',')
    $script:intents = @()
    $null = Stop-AgentRowsBounded @($rows[0], $rows[2], $rows[4]) -GraceSeconds 1 -VerifySeconds 1 -Collective
    Assert-True 'паузой и «Всё» — только у секретаря: это не решение о каждом агенте' (($script:intents -join ',') -eq 'Три') ($script:intents -join ',')

    Write-Host 'Остановлен, пока поднимался:' -ForegroundColor Cyan
    $launchGraceSeconds = 120
    $script:launchRequestedAt = @{ 'C:\x\late' = (Get-Date) }
    $late = [pscustomobject]@{ Key = 'claude:late'; Бот = 'Поздний'; Kind = 'claude'; ProcessId = 0; Dir = 'C:\x\late'; StateCode = 'starting' }
    function Get-AgentStatusRows { return @($late) }
    Assert-True 'гасить нечего — запомнен' ((Stop-RisingAgent $late) -and $script:lateStops.ContainsKey('claude:late'))
    Stop-LateStarts
    Assert-True 'ещё не встал — ждём' ($script:lateStops.Count -eq 1)
    $lateProcess = Start-FakeAgent
    $procs += $lateProcess
    $late.ProcessId = $lateProcess.Id; $late.StateCode = 'idle'
    Stop-LateStarts
    Assert-True 'встал — остановлен' ($lateProcess.HasExited -and $script:lateStops.Count -eq 0)
    # Тот же агент, но лаунчер открыл сам человек: в своём окне или позже, чем открылась бы прежняя вкладка.
    function Get-ProcessSnapshot { return [pscustomobject]@{ ById = @{} } }
    function Get-AgentHolderProcess($Snapshot, [string]$StateDir) { return $script:lateHolder }
    $panelLine = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\app\agents\claude\launch.ps1" -AgentId late'
    foreach ($case in @(@('вкладка прежнего запуска', $panelLine, 3, $true), @('команда в своём окне', 'powershell.exe', -600, $false), @('лаунчер открыт через полминуты', $panelLine, 30, $false))) {
        $name, $line, $openedAfter, $stopped = $case
        $script:intents = @(); $script:lateStops = @{}
        Add-LateStop $late
        $script:lateHolder = [pscustomobject]@{ Name = 'powershell.exe'; CommandLine = $line; CreationDate = $script:lateStops['claude:late'].At.AddSeconds($openedAfter) }
        $lateProcess = Start-FakeAgent
        $procs += $lateProcess
        $late.ProcessId = $lateProcess.Id
        Stop-LateStarts
        Assert-True ('{0} — {1}' -f $name, $(if ($stopped) { 'остановлен' } else { 'работает дальше' })) ($lateProcess.HasExited -eq $stopped -and $script:lateStops.Count -eq 0 -and $script:intents.Count -eq 1)
    }
    . (Get-RealFunction 'Get-ProcessSnapshot', 'Get-AgentHolderProcess')
    $late.ProcessId = 0; $late.StateCode = 'sleeping'; $script:launchRequestedAt = @{}
    Assert-True 'не поднимается — помнить нечего' (-not (Stop-RisingAgent $late) -and $script:lateStops.Count -eq 0)

    Write-Host 'Метка переезда (та же, что у console-core/panel-stop-mark.mjs):' -ForegroundColor Cyan
    $home2 = Join-Path ([IO.Path]::GetTempPath()) ('agent-quit-' + [guid]::NewGuid().ToString('N'))
    $marks = Join-Path $home2 'marks'
    New-Item -ItemType Directory -Force -Path $marks | Out-Null
    $savedHome = $env:AGENT_CONSOLE_HOME
    $env:AGENT_CONSOLE_HOME = $home2
    try {
        $port = 47000 + (Get-Random -Maximum 1000)
        Assert-True 'нет настроек панели — метки нет' ($null -eq (Get-MoveHold $marks))
        [IO.File]::WriteAllText((Join-Path $home2 'web-panel.json'), ('{{"port":{0},"secret":"s"}}' -f $port), (New-Object Text.UTF8Encoding $false))
        Assert-True 'нет метки — супервизор встаёт' ($null -eq (Get-MoveHold $marks))
        # Метку пишет сам Node (writeStopMark): имя файла и поля — его, а не копия в тесте.
        $node = "import('file:///" + ((Join-Path (Split-Path $PSScriptRoot -Parent) 'console-core\panel-stop-mark.mjs') -replace '\\', '/') + "').then((m) => m.writeStopMark(Number(process.argv[1]), process.argv[2], { dir: process.argv[3], pid: Number(process.argv[4]) || null }))"
        $write = { param($reason, $movePid) & node -e $node $port $reason $marks $movePid | Out-Null }
        & $write 'move' $PID
        Assert-True 'идёт переезд — супервизор не встаёт' ($null -ne (Get-MoveHold $marks))
        & $write 'stop' 0
        Assert-True '«Остановить» — не переезд' ($null -eq (Get-MoveHold $marks))
        & $write 'move' $procs[0].Id
        Assert-True 'процесса переезда нет — метка не держит' ($null -eq (Get-MoveHold $marks))
        & $write 'move' $PID
        Assert-True 'срок метки вышел — не держит' ($null -eq (Get-MoveHold $marks (Get-Date).AddHours(3)))
        $mark = [IO.File]::ReadAllText((Get-ChildItem -LiteralPath $marks -Filter '*.stopped.json')[0].FullName) | ConvertFrom-Json
        Assert-True 'в метке — время запуска переезда' ($null -ne $mark.started) ($mark | ConvertTo-Json -Compress)
        # Номер умершего переезда достался другой программе: номер жив, время запуска — другое.
        $nodeStarted = $node.Replace('pid: Number(process.argv[4]) || null }', 'pid: Number(process.argv[4]) || null, started: Number(process.argv[5]) }')
        $startedMs = [DateTimeOffset]::new((Get-Process -Id $PID).StartTime).ToUnixTimeMilliseconds()
        & node -e $nodeStarted $port 'move' $marks $PID ($startedMs - 3600000) | Out-Null
        Assert-True 'номер переезда жив, но запущен не тогда — не держит' ($null -eq (Get-MoveHold $marks))
        & node -e $nodeStarted $port 'move' $marks $PID $startedMs | Out-Null
        Assert-True 'то же время запуска — держит' ($null -ne (Get-MoveHold $marks))
        # Записанное Node («сейчас минус uptime») позже времени создания процесса системой — на
        # холодном запуске на секунды: это тот же переезд, супервизор не встаёт посреди него.
        & node -e $nodeStarted $port 'move' $marks $PID ($startedMs + 30000) | Out-Null
        Assert-True 'записано на 30 с позже, чем видит система (холодный запуск) — держит' ($null -ne (Get-MoveHold $marks))
        # Допуск сверки — из общей с Node таблицы console-core\panel-stop-mark.json, а не числом в коде.
        & node -e $nodeStarted $port 'move' $marks $PID ($startedMs - 30000) | Out-Null
        Assert-True 'запущен на 30 с позже записанного — не держит (допуск таблицы — 5 с)' ($null -eq (Get-MoveHold $marks))
        $savedTable = Get-StopMarkTable
        $script:stopMarkTable = ($savedTable | ConvertTo-Json | ConvertFrom-Json)
        $script:stopMarkTable.startSlackSeconds = 60
        try { Assert-True 'тот же случай с допуском 60 с в таблице — держит' ($null -ne (Get-MoveHold $marks)) }
        finally { $script:stopMarkTable = $savedTable }

        # Временная папка — как у Node: TEMP раньше TMP (GetTempPath берёт TMP первым).
        $tempA = Join-Path $home2 'temp-a'; $tempB = Join-Path $home2 'temp-b'
        New-Item -ItemType Directory -Force -Path $tempA, $tempB | Out-Null
        $savedTemp = $env:TEMP; $savedTmp = $env:TMP
        try {
            $env:TEMP = $tempA; $env:TMP = $tempB
            $nodeTemp = "import('file:///" + ((Join-Path (Split-Path $PSScriptRoot -Parent) 'console-core\panel-stop-mark.mjs') -replace '\\', '/') + "').then((m) => m.writeStopMark(Number(process.argv[1]), 'move', { pid: Number(process.argv[2]) }))"
            & node -e $nodeTemp $port $PID | Out-Null
            Assert-True 'Node пишет метку в TEMP' (@(Get-ChildItem -LiteralPath $tempA -Filter '*.stopped.json').Count -eq 1)
            Assert-True 'супервизор ищет её там же (TEMP, а не TMP)' ((Get-NodeTempDir) -eq $tempA -and $null -ne (Get-MoveHold))
        }
        finally { $env:TEMP = $savedTemp; $env:TMP = $savedTmp }
    }
    finally {
        $env:AGENT_CONSOLE_HOME = $savedHome
        if (-not (Remove-TestTempDir $home2)) { $script:failed++ }
    }

    Write-Host 'Номер вышедшего агента у другого процесса — не агент:' -ForegroundColor Cyan
    $gone = Start-FakeAgent
    $other = Start-FakeAgent
    $procs += $gone, $other
    $handle = Get-AgentProcessHandle $gone.Id
    Assert-True 'дескриптор процесса агента взят' ($null -ne $handle -and $handle.Held)
    Assert-True 'живой — не вышел' (-not (Test-AgentProcessGone $handle))
    Stop-Process -Id $gone.Id -Force; $gone.WaitForExit()
    # Как если бы номер достался другой программе: Id — живого процесса, объект — вышедшего.
    $reused = [pscustomobject]@{ Id = $other.Id; Process = $handle.Process; StartTime = $handle.StartTime; Held = $true }
    Assert-True 'вышел — хотя номер жив у другого процесса (по дескриптору)' (Test-AgentProcessGone $reused)
    $reusedNoHandle = [pscustomobject]@{ Id = $other.Id; Process = $null; StartTime = $handle.StartTime; Held = $false }
    Assert-True 'вышел — по времени запуска, когда дескриптора нет' (Test-AgentProcessGone $reusedNoHandle)
    $sameNoHandle = [pscustomobject]@{ Id = $other.Id; Process = $null; StartTime = (Get-Process -Id $other.Id).StartTime; Held = $false }
    Assert-True 'негатив-контроль: тот же процесс без дескриптора — жив' (-not (Test-AgentProcessGone $sameNoHandle))

    Write-Host 'Дерево по снимку: сирота с чужим номером родителя — не потомок:' -ForegroundColor Cyan
    # Посторонняя программа, чья запускалка вышла, а номер достался процессу в дереве агента.
    $t0 = Get-Date '2026-01-01T10:00:00'
    $fake = @{
        100 = [pscustomobject]@{ ProcessId = 100; ParentProcessId = 1;   CreationDate = $t0.AddMinutes(10) }   # корень агента
        101 = [pscustomobject]@{ ProcessId = 101; ParentProcessId = 100; CreationDate = $t0.AddMinutes(11) }   # его ребёнок
        102 = [pscustomobject]@{ ProcessId = 102; ParentProcessId = 101; CreationDate = $t0.AddMinutes(12) }   # внук
        200 = [pscustomobject]@{ ProcessId = 200; ParentProcessId = 101; CreationDate = $t0 }                  # чужая программа: номер её умершей запускалки = 101
        201 = [pscustomobject]@{ ProcessId = 201; ParentProcessId = 200; CreationDate = $t0.AddMinutes(1) }    # её ребёнок
        103 = [pscustomobject]@{ ProcessId = 103; ParentProcessId = 100; CreationDate = $null }                # время неизвестно — верим номеру
    }
    $found = @(Get-ProcessTreeDescendants $fake 100 | Sort-Object)
    Assert-True 'потомки агента — свои, включая без времени' (($found -join ',') -eq '101,102,103') ($found -join ',')
    Assert-True 'чужая программа и её дети не в дереве агента' (-not ($found -contains 200) -and -not ($found -contains 201)) ($found -join ',')
    $real = (Get-ProcessSnapshotWithoutWmi).ById
    Assert-True 'снимок без WMI: свой процесс со временем запуска' ($real[$PID] -and $real[$PID].CreationDate -and [int]$real[$PID].ParentProcessId -gt 0)
    $selfCim = CimCmdlets\Get-CimInstance Win32_Process -Filter "ProcessId=$PID"
    Assert-True 'время запуска без WMI совпадает с WMI до секунды' ([math]::Abs(($real[$PID].CreationDate - $selfCim.CreationDate).TotalSeconds) -lt 1) ("{0} / {1}" -f $real[$PID].CreationDate, $selfCim.CreationDate)

    Write-Host 'Агент в задании Windows: снимаются ровно участники задания:' -ForegroundColor Cyan
    $jobDir = Join-Path ([IO.Path]::GetTempPath()) ('agent-quit-job-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $jobDir | Out-Null
    try {
        $childFile = Join-Path $jobDir 'child'
        $jobScript = (". '{0}'; Import-AgentJobTypes; `$job = [LiverAgentJob]::Enter(); " -f (Join-Path $panelDir 'agent-job.ps1')) +
            ("`$c = Start-Process -FilePath powershell.exe -ArgumentList '-NoProfile','-Command','Start-Sleep -Seconds 120' -WindowStyle Hidden -PassThru; [IO.File]::WriteAllText('{0}', [string]`$c.Id); Start-Sleep -Seconds 120" -f $childFile)
        $launcher = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-Command', $jobScript) -WindowStyle Hidden -PassThru
        $foreign = Start-FakeAgent   # чужая программа: не в задании агента
        $procs += $launcher; $procs += $foreign
        $jobChild = $null
        $childId = Wait-ChildText $childFile
        if ($childId) { $jobChild = Get-Process -Id ([int]$childId) -ErrorAction SilentlyContinue }
        if ($jobChild) { $procs += $jobChild }
        Import-AgentJobTypes
        $members = [LiverAgentJob]::MembersOf($launcher.Id)
        Assert-True 'задание лаунчера открывается по номеру и времени запуска' ($null -ne $members -and ($members -contains $launcher.Id) -and $jobChild -and ($members -contains $jobChild.Id)) ("участники: {0}" -f (@($members) -join ','))
        Assert-True 'у процесса без задания — нет задания' ($null -eq [LiverAgentJob]::MembersOf($foreign.Id))
        $null = Stop-AgentTrees @([pscustomobject]@{ Root = $launcher.Id; Marker = '' })
        $childGone = $jobChild -and $jobChild.WaitForExit(10000)
        $null = $launcher.WaitForExit(10000)
        Assert-True 'по заданию сняты лаунчер и его ребёнок' ($launcher.HasExited -and $childGone)
        Assert-True 'чужая программа вне задания жива' (-not $foreign.HasExited)

        # Строка агента называет не лаунчер, а процесс под ним (claude.exe, node моста): задание — лаунчера.
        $q = { param($text) "'" + $text.Replace("'", "''") + "'" }
        $writeScript = { param($path, $text) New-Item -ItemType Directory -Force -Path (Split-Path $path -Parent) | Out-Null; [IO.File]::WriteAllText($path, $text, (New-Object Text.UTF8Encoding $true)) }
        $service = Join-Path $jobDir 'panel\launch-all.ps1'
        $mainScript = Join-Path $jobDir 'main.ps1'
        $launcherScript = Join-Path $jobDir 'agents\claude\launch.ps1'
        $idsFile = Join-Path $jobDir 'ids'
        $leftFile = Join-Path $jobDir 'left'
        & $writeScript $service 'Start-Sleep -Seconds 120'
        & $writeScript $mainScript (@'
$child = Start-Process powershell.exe -ArgumentList '-NoProfile','-Command','Start-Sleep -Seconds 120' -WindowStyle Hidden -PassThru
$service = Start-Process powershell.exe -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',('"{0}"' -f SERVICE) -WindowStyle Hidden -PassThru
[IO.File]::WriteAllText((IDS + '.tmp'), ('{0} {1} {2}' -f $PID, $child.Id, $service.Id)); Move-Item (IDS + '.tmp') IDS
Start-Sleep -Seconds 120
'@.Replace('SERVICE', (& $q $service)).Replace('IDS', (& $q $idsFile)))
        & $writeScript $launcherScript (@'
. JOBS
Import-AgentJobTypes; $job = [LiverAgentJob]::Enter()
$main = Start-Process powershell.exe -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',('"{0}"' -f MAIN) -WindowStyle Hidden -PassThru
$main.WaitForExit(); [IO.File]::WriteAllText(LEFT, 'x')
'@.Replace('JOBS', (& $q (Join-Path $panelDir 'agent-job.ps1'))).Replace('MAIN', (& $q $mainScript)).Replace('LEFT', (& $q $leftFile)))
        $launcher = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"{0}"' -f $launcherScript), '-AgentId', 'a') -WindowStyle Hidden -PassThru
        $procs += $launcher
        $main, $child, $panel = @((Wait-ChildText $idsFile 60) -split ' ' | ForEach-Object { Get-Process -Id ([int]$_) -ErrorAction SilentlyContinue })
        $procs += @($main, $child, $panel | Where-Object { $_ })
        Assert-True 'задание процесса агента — задание его лаунчера' ((Get-AgentJobOwner $main.Id (Get-ProcessSnapshotWithoutWmi).ById).Launcher -eq $launcher.Id)
        $null = Stop-AgentTrees @([pscustomobject]@{ Root = $main.Id; Marker = '' })
        Assert-True 'сняты процесс агента и его ребёнок' ($main.WaitForExit(10000) -and $child.WaitForExit(10000))
        $null = $launcher.WaitForExit(20000)
        Assert-True 'лаунчер не снят, а вышел сам: вкладка закрывается штатно' ($launcher.HasExited -and (Test-Path -LiteralPath $leftFile))
        Assert-True 'служба панели, поднятая агентом, жива' (-not $panel.HasExited)
        Stop-Process -Id $panel.Id -Force -ErrorAction SilentlyContinue
        $null = $panel.WaitForExit(10000)
    }
    finally { if (-not (Remove-TestTempDir $jobDir)) { $script:failed++ } }

    Write-Host 'Настоящий Stop-AgentFromRow: снимок без WMI, WMI без ответа:' -ForegroundColor Cyan
    . (Get-RealFunction 'Stop-AgentFromRow', 'Write-SupervisorProblem', 'Clear-SupervisorProblem')   # выше были подменены
    function Get-RowEngine($Row) { return [pscustomobject]@{ harness = 'claude' } }
    # Сбой WMI супервизор пишет в журнал (Write-SupervisorProblem): здесь — в список, а не в файл.
    $script:supervisorLog = New-Object System.Collections.Generic.List[string]
    function Write-SupervisorLog([string]$Text) { $script:supervisorLog.Add($Text) }
    $script:supervisorProblems = @{}
    $script:lastGoodProcesses = $null
    $script:processSnapshot = $null
    $script:processSnapshotHoldUntil = [DateTime]::MinValue
    $script:cimCalls = 0
    $script:wmiHung = $false
    function Get-CimInstance {
        $script:cimCalls++
        if ($script:wmiHung) { return }   # WMI не ответил за свой предел — пусто
        Start-Sleep -Milliseconds 600     # медленный WMI: снимок старше 500 мс, прежний код снимал бы заново на каждого
        CimCmdlets\Get-CimInstance @args
    }
    $fleet = @(1..4 | ForEach-Object { Start-FakeAgent })
    $procs += $fleet
    $rows = @(0..3 | ForEach-Object { New-FakeRow ('Агент{0}' -f $_) 'claude' $fleet[$_] })
    $result = Stop-AgentRowsBounded $rows -GraceSeconds 1 -VerifySeconds 3
    Assert-True 'WMI остановке не нужен: снимок — Toolhelp' ($script:cimCalls -eq 0) ("снимков: {0}" -f $script:cimCalls)
    Assert-True 'все сняты деревом' (@($result.Stopped).Count -eq 4 -and @($fleet | Where-Object { -not $_.HasExited }).Count -eq 0) ($result | ConvertTo-Json -Compress -Depth 3)

    $script:wmiHung = $true
    $script:cimCalls = 0
    $fleet = @(1..3 | ForEach-Object { Start-FakeAgent })
    $procs += $fleet
    $rows = @(0..2 | ForEach-Object { New-FakeRow ('Агент{0}' -f $_) 'claude' $fleet[$_] })
    $began = Get-Date
    $result = Stop-AgentRowsBounded $rows -GraceSeconds 1 -VerifySeconds 3
    $elapsed = ((Get-Date) - $began).TotalSeconds
    Assert-True 'WMI без ответа — процессы агентов всё равно сняты (снимок без WMI)' (@($result.Stopped).Count -eq 3 -and @($fleet | Where-Object { -not $_.HasExited }).Count -eq 0) ($result | ConvertTo-Json -Compress -Depth 3)
    Assert-True 'и за предел, без обращений к WMI' ($elapsed -lt 15 -and $script:cimCalls -eq 0) ("{0:N1} с, обращений: {1}" -f $elapsed, $script:cimCalls)

    # Агент — лаунчер с дочерним процессом (как claude.exe, app-server Codex, дети MCP).
    # Windows не снимает детей вместе с родителем: снять один корень — дети продолжают писать
    # в папку агента, а переезд считал бы его остановленным.
    Write-Host 'WMI без ответа, у агента есть дочерний процесс:' -ForegroundColor Cyan
    $treeDir = Join-Path ([IO.Path]::GetTempPath()) ('agent-quit-tree-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $treeDir | Out-Null
    $script:treeDir = $treeDir
    function Start-FakeAgentWithChild([string]$Name) {
        $childFile = Join-Path $script:treeDir ($Name + '.child')
        $command = '$c = Start-Process -FilePath powershell.exe -ArgumentList ''-NoProfile'',''-Command'',''Start-Sleep -Seconds 120'' -WindowStyle Hidden -PassThru; [IO.File]::WriteAllText(''{0}'', [string]$c.Id); Start-Sleep -Seconds 120' -f $childFile
        $parent = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-Command', $command) -WindowStyle Hidden -PassThru
        $child = $null
        $childId = Wait-ChildText $childFile 20
        if ($childId) { $child = Get-Process -Id ([int]$childId) -ErrorAction SilentlyContinue }
        return [pscustomobject]@{ Parent = $parent; Child = $child }
    }
    try {
        $tree = Start-FakeAgentWithChild 'tree'
        $procs += $tree.Parent; if ($tree.Child) { $procs += $tree.Child }
        Assert-True 'заглушка: у агента есть живой дочерний процесс' ($null -ne $tree.Child -and -not $tree.Child.HasExited)
        $result = Stop-AgentRowsBounded @((New-FakeRow 'Дерево' 'claude' $tree.Parent)) -GraceSeconds 1 -VerifySeconds 3
        $childGone = $tree.Child.WaitForExit(5000)
        Assert-True 'WMI без ответа — снят и дочерний процесс агента (снимок без WMI), а не только корень' ($tree.Parent.HasExited -and $childGone) ("корень вышел: {0}, ребёнок вышел: {1}" -f $tree.Parent.HasExited, $childGone)
        Assert-True 'и агент засчитан остановленным' ((@($result.Stopped) -join ',') -eq 'Дерево' -and @($result.Failed).Count -eq 0) ($result | ConvertTo-Json -Compress -Depth 3)

        # Нет и снимка без WMI: снят только корень, агент НЕ засчитан остановленным, и переезд
        # откажет, а не перенесёт папки под живыми детьми.
        function Get-ProcessSnapshotWithoutWmi { throw 'Toolhelp: 5' }
        $tree = Start-FakeAgentWithChild 'orphan'
        $procs += $tree.Parent; if ($tree.Child) { $procs += $tree.Child }
        $result = Stop-AgentRowsBounded @((New-FakeRow 'Сирота' 'claude' $tree.Parent)) -GraceSeconds 1 -VerifySeconds 2
        $null = $tree.Parent.WaitForExit(5000)
        Assert-True 'негатив-контроль: снят один корень — дочерний процесс жив' ($tree.Parent.HasExited -and $tree.Child -and -not $tree.Child.HasExited)
        Assert-True 'не подтверждено снятие дерева — агент не остановлен, хотя корень вышел, причина названа' (@($result.Stopped).Count -eq 0 -and @($result.Failed).Count -eq 1 -and $result.Failed[0].Reason -match 'дочерние') ($result | ConvertTo-Json -Compress -Depth 3)
        Assert-True 'сбой WMI записан в журнал супервизора один раз' (@($script:supervisorLog).Count -eq 1) (@($script:supervisorLog) -join ' | ')
        Remove-Item Function:\Get-ProcessSnapshotWithoutWmi
    }
    finally { if (-not (Remove-TestTempDir $treeDir)) { $script:failed++ } }
    $script:wmiHung = $false
}
finally {
    foreach ($p in $procs) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
}

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed)
if ($failed -gt 0) { exit 1 }
