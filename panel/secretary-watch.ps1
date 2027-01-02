# Сторож секретарей: упавшую службу супервизор поднимает сам, остановленную оператором — нет.
#
# Лаунчер и мост секретаря может снять сама Windows (например, закрыв окно терминала
# целиком при перезапуске службы AppX). Агента Claude в таком случае поднимает сообщение
# (сон), а секретаря — никто, кроме сторожа: без него секретарь лежал бы до следующего
# старта супервизора, и это выглядело бы как штатное состояние.
#
# Кого и когда поднимать — restart-policy.ps1, запускает Invoke-SecretaryWatch (supervisor-wake-sleep.ps1) тем же
# путём, что кнопка «Запустить»: замок экземпляра, сверка доступа, лаунчер. «В резерв» и «Остановить» человека
# пишут отметку на диск (operator-stop.ps1): секретарь «в резерве», его не поднимает ни сторож, ни старт
# супервизора, и это не неполадка. Снимает отметку «Запустить» (у строки «в резерве» — «Вернуть из
# резерва») или «Перезапустить».

# «В резерв»: секретарь выключен намеренно и держится про запас. Живого гасит (как
# «Остановить»), упавшего — только отмечает, чтобы сторож перестал его поднимать. Отметка
# та же, что у «Остановить» (operator-stop.json): строка становится «в резерве». Только
# секретарь: Claude и Codex и так спят, пока им не пишут.
function Invoke-SecretaryReserve($Row, [string]$Name) {
    if (-not $Row -or $Row.Kind -ne 'secretary' -or -not $Row.Dir) { return (New-PanelActionResult $false (Get-PanelText 'ps.action.reserve_secretary_only')) }
    $alive = Test-RowOccupied $Row   # и лаунчер, который ещё поднимается или прибирает
    # Ждал подъёма после паузы: отметку поставила пауза, а не владелец, — его решение исполняется.
    $lifted = @(Stop-PauseResumeOf @($Row))
    if (-not $alive -and $lifted.Count -eq 0 -and (Test-AgentOperatorStop ([string]$Row.Dir))) { return (New-PanelActionResult $false (Get-PanelText 'ps.action.reserve_already' @{ name = $Name })) }
    $null = Stop-RisingAgent $Row
    Set-AgentOperatorIntent $Row $true
    if ($alive) { Stop-AgentFromRow $Row }
    return (New-PanelActionResult $true (Get-PanelText 'ps.action.reserve_done' @{ name = $Name }))
}

# Последнее сообщение секретаря: самая свежая запись переписки (conversations\<чат>.json)
# или разговора с оператором (operator-dialogue.json). Не время запуска службы (bridge.pid):
# по нему «последнее сообщение» у давно запущенного секретаря врало бы.
# Та же формула на Node — secretaryLastActivity в console-core/service/fleet.mjs.
function Get-SecretaryLastActivity([string]$Dir) {
    if (-not $Dir) { return $null }
    $newest = $null
    $paths = @((Join-Path $Dir 'operator-dialogue.json'))
    $conversations = Join-Path $Dir 'conversations'
    try { if ([IO.Directory]::Exists($conversations)) { $paths += @([IO.Directory]::GetFiles($conversations, '*.json')) } } catch { <# папка занята — время по остальным записям #> }
    foreach ($path in $paths) {
        if (-not [IO.File]::Exists($path)) { continue }
        $time = [IO.File]::GetLastWriteTime($path)
        if (-not $newest -or $time -gt $newest) { $newest = $time }
    }
    return $newest
}
