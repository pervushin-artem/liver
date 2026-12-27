# Остановка флота с пределом времени (panel/agent-quit.ps1) — исполнением, на настоящих
# процессах-заглушках.
#
# Инцидент 27.12.2026: «Разложить по проектам» отправило службе quit agents; остановились
# все, кроме двух агентов посреди хода, а ответа служба так и не дала — переезд ждал 180 с и
# откатился. Здесь: свободные гасятся сразу, «занятый» Codex (просьба прервать ход) ждётся
# общим пределом и снимается деревом, упрямый (процесс не завершается) назван с причиной —
# и всё это за ограниченное время. Плюс метка переезда (Get-MoveHold) — тот же файл, что
# пишет console-core/panel-stop-mark.mjs: по ней супервизор не встаёт посреди переезда.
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
    }
    finally {
        $env:AGENT_CONSOLE_HOME = $savedHome
        Remove-Item -LiteralPath $home2 -Recurse -Force -ErrorAction SilentlyContinue
    }
}
finally {
    foreach ($p in $procs) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
}

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed)
if ($failed -gt 0) { exit 1 }
