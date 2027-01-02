# Сторож секретарей: упавшую службу супервизор поднимает сам, остановленную оператором — нет.
#
# Лаунчер и мост секретаря может снять сама Windows (например, закрыв окно терминала
# целиком при перезапуске службы AppX). Агента Claude в таком случае поднимает сообщение
# (сон), а секретаря — никто, кроме сторожа: без него секретарь лежал бы до следующего
# старта супервизора, и это выглядело бы как штатное состояние.
#
# Здесь — только решения и отметка «остановлен оператором». Запуск делает вызывающий
# (Invoke-SecretaryWatch, supervisor-wake-sleep.ps1) тем же путём, что кнопка «Запустить»: замок
# экземпляра, сверка доступа, вкладка с лаунчером. Решение вынесено ради проверки
# исполнением: launch-all.ps1 при загрузке поднимает агентов.
#
# Политика (по образцу будильника agent-wake.ps1; числа — restart в console-core\supervisor-policy.json,
# те же, что у подъёмов службы Linux и macOS, console-core/service/restart-policy.mjs):
#   - выдержка перед подъёмом растёт: 1, 5, 15 минут от момента, когда смерть замечена;
#   - третий подъём за час — последний: следующая смерть в том же часе останавливает
#     сторожа, строка становится «ПАДАЕТ» и зовёт человека. Бесконечный цикл подъёмов
#     падающей службы прятал бы поломку за видимостью работы;
#   - «В резерв» и «Остановить» оператора пишут отметку на диск: секретарь «в резерве»,
#     его не поднимает ни сторож, ни старт супервизора, и это не неполадка. Снимает отметку
#     «Запустить» (у строки «в резерве» — «Вернуть из резерва») или «Перезапустить».

# Отметка живёт в каталоге состояния секретаря, а не в памяти супервизора: решение
# оператора обязано пережить перезапуск супервизора, иначе первый же старт поднял бы
# секретаря, которого остановили намеренно.
function Get-SecretaryStopMarkerPath([string]$Dir) { return (Join-Path $Dir 'operator-stop.json') }

function Test-SecretaryOperatorStop([string]$Dir) {
    if (-not $Dir) { return $false }
    return [IO.File]::Exists((Get-SecretaryStopMarkerPath $Dir))
}

function Set-SecretaryOperatorStop([string]$Dir, [datetime]$Now = (Get-Date)) {
    $body = ConvertTo-Json -Compress -InputObject ([ordered]@{ stoppedAt = $Now.ToString('o'); by = 'operator' })
    [IO.File]::WriteAllText((Get-SecretaryStopMarkerPath $Dir), $body, (New-Object Text.UTF8Encoding $false))
}

function Clear-SecretaryOperatorStop([string]$Dir) {
    $path = Get-SecretaryStopMarkerPath $Dir
    if ([IO.File]::Exists($path)) { [IO.File]::Delete($path) }
}

# Сдался ли сторож по этому секретарю: строка тогда «ПАДАЕТ», а не «упал».
# Неживой секретарь без отметки оператора по определению упал: он не спит никогда.
function Test-SecretaryWatchGaveUp([hashtable]$State, [string]$Dir) {
    $entry = $State[$Dir]
    return [bool]($entry -and $entry.GaveUp)
}

function Reset-SecretaryWatch([hashtable]$State, [string]$Dir) {
    if ($State.ContainsKey($Dir)) { $State.Remove($Dir) }
}

function Resolve-SecretaryRevivePlan {
    <#
    .SYNOPSIS
    Кого из секретарей поднимать на этом тике. Мутирует $State, возвращает решение.

    .DESCRIPTION
    Строка: Dir, ProcessId (>0 — служба жива), StateCode ('manual' — тоже жива, запущена вручную), OperatorStopped, Disabled.

    .OUTPUTS
    Revive — строки к подъёму; GaveUp — кто сдался ИМЕННО на этом тике (для журнала,
    один раз); Recovered — кто снова жив после подъёма сторожем; Skipped — остальные
    неживые с причиной. Не заданные выдержки, предел и окно — из restart в
    console-core\supervisor-policy.json (Get-SupervisorPolicy).
    #>
    param(
        [object[]]$Rows,
        [hashtable]$State,
        [datetime]$Now,
        [int[]]$BackoffMinutes = @(),
        [int]$MaxRestarts = 0,
        [int]$WindowMinutes = 0
    )
    $policy = (Get-SupervisorPolicy).restart
    if (@($BackoffMinutes).Count -eq 0) { $BackoffMinutes = @($policy.backoffMinutes | ForEach-Object { [int]$_ }) }
    if ($MaxRestarts -le 0) { $MaxRestarts = [int]$policy.maxRestarts }
    if ($WindowMinutes -le 0) { $WindowMinutes = [int]$policy.windowMinutes }

    $revive = @(); $gaveUp = @(); $recovered = @(); $skipped = @()
    foreach ($row in @($Rows)) {
        $dir = [string]$row.Dir
        if (-not $dir) { continue }
        # Имя локальной переменной не совпадает с параметром $State (PowerShell не
        # различает регистр — см. agent-wake.ps1).
        $entry = $State[$dir]

        if ([int]$row.ProcessId -gt 0 -or [string]$row.StateCode -eq 'manual') {
            if ($entry) {
                if ($entry.AwaitingUp) { $recovered += [pscustomobject]@{ Row = $row; DownSince = $entry.DownSince } }
                $entry.DownSince = $null
                $entry.AwaitingUp = $false
                $entry.GaveUp = $false
            }
            continue
        }

        # Решение оператора сильнее сторожа: остановленного не поднимаем и не помним.
        if ($row.OperatorStopped) { Reset-SecretaryWatch $State $dir; $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'operator-stop' }; continue }
        if ($row.Disabled) { Reset-SecretaryWatch $State $dir; $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'disabled' }; continue }
        # Лаунчер такого не поднимет; подъём не засчитывается, отсчёт выдержки идёт.
        if ([string]$row.StateCode -eq 'access-blocked') { $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'access' }; continue }
        # Без токена служба не встанет: подъёмы по кругу довели бы до «ПАДАЕТ». Появился — поднимет обычная выдержка.
        if ([string]$row.StateCode -eq 'need-token') { $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'token' }; continue }
        # Вкладка уже открыта (кнопкой, стартом или прошлым подъёмом) — ждём её.
        if ([string]$row.StateCode -eq 'starting') { $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'starting' }; continue }

        if (-not $entry) {
            $entry = [pscustomobject]@{ DownSince = $null; Restarts = @(); AwaitingUp = $false; GaveUp = $false }
            $State[$dir] = $entry
        }
        # Подъём, после которого служба так и не ожила, — тоже падение: отсчёт заново.
        if (-not $entry.DownSince -or $entry.AwaitingUp) { $entry.DownSince = $Now; $entry.AwaitingUp = $false }
        $entry.Restarts = @($entry.Restarts | Where-Object { ($Now - $_).TotalMinutes -lt $WindowMinutes })

        $done = $entry.Restarts.Count
        if ($done -ge $MaxRestarts) {
            if (-not $entry.GaveUp) { $entry.GaveUp = $true; $gaveUp += $row }
            $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'exhausted' }
            continue
        }
        $wait = $BackoffMinutes[[Math]::Min($done, $BackoffMinutes.Count - 1)]
        if (($Now - $entry.DownSince).TotalMinutes -lt $wait) {
            $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'backoff'; Attempt = $done + 1; DueAt = $entry.DownSince.AddMinutes($wait) }
            continue
        }
        $revive += $row
    }
    return [pscustomobject]@{ Revive = @($revive); GaveUp = @($gaveUp); Recovered = @($recovered); Skipped = @($skipped) }
}

# Подъём засчитывается по факту попытки, а не по успеху: иначе подъём, который каждый
# раз отказывает, крутился бы вечно (тот же урок, что Set-WakeAttempted).
function Set-SecretaryRevived([hashtable]$State, [string]$Dir, [datetime]$Now) {
    $entry = $State[$Dir]
    if (-not $entry) { return 0 }
    $entry.Restarts = @($entry.Restarts) + $Now
    $entry.AwaitingUp = $true
    return @($entry.Restarts).Count
}

# «В резерв»: секретарь выключен намеренно и держится про запас. Живого гасит (как
# «Остановить»), упавшего — только отмечает, чтобы сторож перестал его поднимать. Отметка
# та же, что у «Остановить» (operator-stop.json): строка становится «в резерве». Только
# секретарь: Claude и Codex и так спят, пока им не пишут.
function Invoke-SecretaryReserve($Row, [string]$Name) {
    if (-not $Row -or $Row.Kind -ne 'secretary' -or -not $Row.Dir) { return (New-PanelActionResult $false (Get-PanelText 'ps.action.reserve_secretary_only')) }
    $alive = Test-RowOccupied $Row   # и лаунчер, который ещё поднимается или прибирает
    # Ждал подъёма после паузы: отметку поставила пауза, а не владелец, — его решение исполняется.
    $lifted = @(Stop-PauseResumeOf @($Row))
    if (-not $alive -and $lifted.Count -eq 0 -and (Test-SecretaryOperatorStop ([string]$Row.Dir))) { return (New-PanelActionResult $false (Get-PanelText 'ps.action.reserve_already' @{ name = $Name })) }
    Set-SecretaryOperatorIntent $Row $true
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
