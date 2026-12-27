# Остановка флота с пределом времени (panel/agent-quit.ps1) — исполнением, на настоящих
# процессах-заглушках.
#
# Инцидент 27.12.2026: «Разложить по проектам» отправило службе quit agents; остановились
# все, кроме двух агентов посреди хода, а ответа служба так и не дала — переезд ждал 180 с и
# откатился. Здесь: свободные гасятся сразу, «занятый» Codex (просьба прервать ход) ждётся
# общим пределом и снимается деревом, упрямый (процесс не завершается) назван с причиной —
# и всё это за ограниченное время. Плюс метка переезда (Get-MoveHold) — тот же файл, что
# пишет console-core/panel-stop-mark.mjs: по ней супервизор не встаёт посреди переезда.
# Дальше — с настоящими Stop-AgentFromRow и Get-ProcessSnapshot из launch-all.ps1: один
# снимок WMI на всех, WMI без ответа — процессы всё равно сняты; номер вышедшего агента,
# доставшийся другому процессу, не считается агентом.
$panelDir = Join-Path (Split-Path $PSScriptRoot -Parent) 'panel'
. (Join-Path $panelDir 'agent-config.ps1')
. (Join-Path $panelDir 'agent-quit.ps1')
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

# Подмены пульта: Claude гасится сразу; Codex только получает просьбу (выйдет сам или нет);
# «упрямый» не гасится ничем.
$script:calls = @()
$script:exitOnRequest = @{}
$script:stubborn = @{}
function Set-SecretaryOperatorIntent($Row, [bool]$Stopped) { }
function Stop-AgentFromRow($Row, [switch]$Drain, [switch]$NoWait, [switch]$Kill) {
    $script:calls += ('{0}:{1}' -f $Row.Бот, $(if ($Kill) { 'kill' } elseif ($NoWait) { 'ask' } else { 'stop' }))
    if ($script:stubborn[$Row.Бот]) { return }
    if ($Row.Kind -eq 'codex' -and -not $Kill) {
        if ($script:exitOnRequest[$Row.Бот]) { Stop-Process -Id $Row.ProcessId -Force -ErrorAction SilentlyContinue }
        return 'pending'
    }
    Stop-Process -Id $Row.ProcessId -Force -ErrorAction SilentlyContinue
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
        Remove-Item -LiteralPath $home2 -Recurse -Force -ErrorAction SilentlyContinue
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

    Write-Host 'Настоящие Stop-AgentFromRow и Get-ProcessSnapshot: один снимок WMI, WMI без ответа:' -ForegroundColor Cyan
    $tokens = $null; $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $panelDir 'launch-all.ps1'), [ref]$tokens, [ref]$errors)
    foreach ($fnName in @('Get-ProcessSnapshot', 'Stop-AgentFromRow', 'Stop-AgentTree')) {
        $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fnName }, $true)
        . ([scriptblock]::Create($fn.Extent.Text))
    }
    function Get-RowEngine($Row) { return [pscustomobject]@{ harness = 'claude' } }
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
    Assert-True 'снимок процессов — один на всех агентов' ($script:cimCalls -eq 1) ("снимков: {0}" -f $script:cimCalls)
    Assert-True 'все сняты деревом' (@($result.Stopped).Count -eq 4 -and @($fleet | Where-Object { -not $_.HasExited }).Count -eq 0) ($result | ConvertTo-Json -Compress -Depth 3)

    $script:wmiHung = $true
    $script:cimCalls = 0
    $fleet = @(1..3 | ForEach-Object { Start-FakeAgent })
    $procs += $fleet
    $rows = @(0..2 | ForEach-Object { New-FakeRow ('Агент{0}' -f $_) 'claude' $fleet[$_] })
    $began = Get-Date
    $result = Stop-AgentRowsBounded $rows -GraceSeconds 1 -VerifySeconds 3
    $elapsed = ((Get-Date) - $began).TotalSeconds
    Assert-True 'WMI без ответа — процессы агентов всё равно сняты (Get-Process и Stop-Process -Id)' (@($result.Stopped).Count -eq 3 -and @($fleet | Where-Object { -not $_.HasExited }).Count -eq 0) ($result | ConvertTo-Json -Compress -Depth 3)
    Assert-True 'и за предел, с одним обращением к WMI' ($elapsed -lt 15 -and $script:cimCalls -le 2) ("{0:N1} с, обращений: {1}" -f $elapsed, $script:cimCalls)
    $script:wmiHung = $false
}
finally {
    foreach ($p in $procs) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
}

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed)
if ($failed -gt 0) { exit 1 }
