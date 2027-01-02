# Правила подъёма упавшего — одни для сторожа секретарей (Invoke-SecretaryWatch), подъёма ради принятой
# работы (Invoke-PendingWorkWake) и нового дела — сообщения или срока задания (Start-AgentForMessage).
# Те же, что у службы Linux и macOS (console-core/service/restart-policy.mjs), числа — restart в
# console-core\supervisor-policy.json:
#   - выдержка перед подъёмом растёт: 1, 5, 15 минут от момента, когда падение замечено;
#   - третий подъём за час — последний частый: следующее падение в том же часе — «сдались». Строка становится
#     «ПАДАЕТ», человеку сказано один раз. Дальше — редкие одиночные попытки, через 1, 2, 4 и по 6 часов: сбой
#     сети ночью не оставит агента лежать до утра, а поломку частый круг не прячет;
#   - сдавшемуся верят, когда он проработал steadyMinutes: тогда счёт сброшен и сказано, что он поднят. Упал
#     раньше — он по-прежнему «ПАДАЕТ», и отсчёт попыток продолжается;
#   - новое сообщение сдавшемуся редкой попытки не ждёт: с прошлого падения должна пройти только самая долгая
#     обычная выдержка;
#   - поднятого ради сообщения, у которого принятой работы нет, сам по себе никто не поднимает: его падение только
#     засчитывается (Update-RaiseFall), и выдержку ждёт следующее сообщение.
# Здесь только решения; запускает вызывающий. $State — его память: каталог агента -> запись { DownSince —
# замеченное падение; Restarts — когда поднимали; AwaitingUp — поднят, но живым ещё не виден; UpSince — с какого
# момента снова жив; GaveUpAt — когда сдались ($null — нет); Retries — попыток с тех пор; Message — поднимало
# и новое дело }.

# Сдались ли: строка тогда «ПАДАЕТ», а не «упал».
function Test-RaiseGaveUp([hashtable]$State, [string]$Dir) {
    $entry = $State[$Dir]
    return [bool]($entry -and $entry.GaveUpAt)
}

# Чем неживой агент отличается от спящего: 'crash-loop' — сдались, 'crashed' — поднимали, а он снова лежит;
# пусто — подъёмов не было или после них он работал.
function Get-RaiseStateCode([hashtable]$State, [string]$Dir) {
    $entry = $(if ($State) { $State[$Dir] })
    if (-not $entry) { return '' }
    if ($entry.GaveUpAt) { return 'crash-loop' }
    return $(if (@($entry.Restarts).Count -gt 0 -and $entry.DownSince) { 'crashed' } else { '' })
}

function Reset-RaiseMemory([hashtable]$State, [string]$Dir) {
    if ($State.ContainsKey($Dir)) { $State.Remove($Dir) }
}

function New-RaiseEntry($DownSince = $null) {
    return [pscustomobject]@{ DownSince = $DownSince; Restarts = @(); AwaitingUp = $false; UpSince = $null; GaveUpAt = $null; Retries = 0; Message = $false }
}

# Падение: отсчёт — с него; подъём, после которого служба так и не ожила, — тоже падение. $true — сдались сейчас.
function Add-RaiseFall($Entry, [datetime]$Now) {
    $policy = (Get-SupervisorPolicy).restart
    $Entry.UpSince = $null
    if (-not $Entry.DownSince -or $Entry.AwaitingUp) { $Entry.DownSince = $Now; $Entry.AwaitingUp = $false }
    $Entry.Restarts = @($Entry.Restarts | Where-Object { ($Now - $_).TotalMinutes -lt [int]$policy.windowMinutes })
    if ($Entry.GaveUpAt -or @($Entry.Restarts).Count -lt [int]$policy.maxRestarts) { return $false }
    $Entry.GaveUpAt = $Now
    $Entry.Retries = 0
    return $true
}

# Лежит поднятый ради нового дела, а принятой работы у него нет: падение засчитывается, поднимет следующее дело.
# За час его ни разу не поднимали, и он не «ПАДАЕТ», — счёт забыт. $true — сдались сейчас.
function Update-RaiseFall([hashtable]$State, [string]$Dir, [datetime]$Now) {
    $entry = $State[$Dir]
    $gaveUp = Add-RaiseFall $entry $Now
    if (-not $entry.GaveUpAt -and @($entry.Restarts).Count -eq 0) { Reset-RaiseMemory $State $Dir }
    return $gaveUp
}

# Когда поднимать упавшего; падение не замечено — $null. -Message — его ждёт новое сообщение.
function Get-RaiseDueAt($Entry, [switch]$Message) {
    if (-not $Entry -or -not $Entry.DownSince) { return $null }
    $policy = (Get-SupervisorPolicy).restart
    $steps = @($policy.backoffMinutes); $done = @($Entry.Restarts).Count; $unit = 1
    if ($Entry.GaveUpAt -and $Message) { $done = $steps.Count }
    elseif ($Entry.GaveUpAt) { $steps = @($policy.retryHours); $done = [int]$Entry.Retries; $unit = 60 }
    return ([datetime]$Entry.DownSince).AddMinutes($unit * [int]$steps[[Math]::Min($done, $steps.Count - 1)])
}

# Поднимать ли сейчас ради нового сообщения: счёта подъёмов нет или агент после них работал — сразу, упавшего
# — по выдержке. Падение ещё не замечено — та же выдержка от самого подъёма: работа могла не прочитаться, и
# замечать его некому.
function Test-RaiseForMessage($Entry, [datetime]$Now) {
    if (-not $Entry) { return $true }
    if ($Entry.DownSince -and -not $Entry.AwaitingUp) { return ($Now -ge (Get-RaiseDueAt $Entry -Message)) }
    if (-not $Entry.AwaitingUp -and -not $Entry.GaveUpAt) { return $true }
    $raisedAt = @($Entry.Restarts)[-1]
    return (-not $raisedAt -or $Now -ge $raisedAt.AddMinutes([int]@((Get-SupervisorPolicy).restart.backoffMinutes)[-1]))
}

function Resolve-RaisePlan {
    <#
    .SYNOPSIS
    Кого поднимать на этом тике. Мутирует $State, возвращает решение.

    .DESCRIPTION
    Строка: Dir, ProcessId (>0 — служба жива), StateCode ('manual' — тоже жива, запущена вручную), OperatorStopped, Disabled.

    .OUTPUTS
    Revive — строки к подъёму (сдавшиеся — к редкой попытке: о ней не уведомляют); GaveUp — кто сдался ИМЕННО на
    этом тике (для журнала, один раз); Recovered — чей подъём удался, { Row; DownSince — когда упал; UpAt — когда
    ожил; GaveUp — из сдавшихся, такой уже проработал положенное }; Skipped — остальные неживые с причиной.
    -FirstAtOnce — первый подъём без выдержки: агент не упал, его ждёт работа.
    #>
    param([object[]]$Rows, [hashtable]$State, [datetime]$Now, [switch]$FirstAtOnce)
    $policy = (Get-SupervisorPolicy).restart

    $revive = @(); $gaveUp = @(); $recovered = @(); $skipped = @()
    foreach ($row in @($Rows)) {
        $dir = [string]$row.Dir
        if (-not $dir) { continue }
        # Имя локальной переменной не совпадает с параметром $State (PowerShell не
        # различает регистр — см. agent-wake.ps1).
        $entry = $State[$dir]

        if ([int]$row.ProcessId -gt 0 -or [string]$row.StateCode -eq 'manual') {
            if ($entry) {
                if (-not $entry.UpSince) { $entry.UpSince = $Now }
                if (-not $entry.GaveUpAt) { if ($entry.AwaitingUp) { $recovered += [pscustomobject]@{ Row = $row; DownSince = $entry.DownSince; UpAt = $Now; GaveUp = $false } } }
                elseif (($Now - $entry.UpSince).TotalMinutes -ge [int]$policy.steadyMinutes) {
                    $recovered += [pscustomobject]@{ Row = $row; DownSince = $entry.GaveUpAt; UpAt = $entry.UpSince; GaveUp = $true }
                    $entry.GaveUpAt = $null
                    $entry.Retries = 0
                }
                $entry.DownSince = $null
                $entry.AwaitingUp = $false
                # Поднятый ради нового дела проработал положенное — его остановка позже уже не падение после подъёма.
                if ($entry.Message -and -not $entry.GaveUpAt -and ($Now - $entry.UpSince).TotalMinutes -ge [int]$policy.steadyMinutes) { Reset-RaiseMemory $State $dir }
            }
            continue
        }
        if ($entry) { $entry.UpSince = $null }

        # Решение оператора сильнее правил: остановленного не поднимаем и не помним.
        if ($row.OperatorStopped) { Reset-RaiseMemory $State $dir; $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'operator-stop' }; continue }
        if ($row.Disabled) { Reset-RaiseMemory $State $dir; $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'disabled' }; continue }
        # Лаунчер такого не поднимет; подъём не засчитывается, отсчёт выдержки идёт.
        if ([string]$row.StateCode -eq 'access-blocked') { $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'access' }; continue }
        # Без токена служба не встанет: подъёмы по кругу довели бы до «ПАДАЕТ». Появился — поднимет обычная выдержка.
        if ([string]$row.StateCode -eq 'need-token') { $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'token' }; continue }
        # Вкладка уже открыта (кнопкой, стартом или прошлым подъёмом) — ждём её.
        if ([string]$row.StateCode -eq 'starting') { $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'starting' }; continue }

        if (-not $entry) { $entry = $State[$dir] = New-RaiseEntry $(if ($FirstAtOnce) { $Now.AddDays(-1) }) }
        if (Add-RaiseFall $entry $Now) { $gaveUp += $row }
        $due = Get-RaiseDueAt $entry
        if ($Now -ge $due) { $revive += $row; continue }
        if ($entry.GaveUpAt) { $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'exhausted'; DueAt = $due } }
        else { $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'backoff'; Attempt = @($entry.Restarts).Count + 1; DueAt = $due } }
    }
    return [pscustomobject]@{ Revive = @($revive); GaveUp = @($gaveUp); Recovered = @($recovered); Skipped = @($skipped) }
}

# Подъём засчитывается по факту попытки, а не по успеху: иначе подъём, который каждый
# раз отказывает, крутился бы вечно (тот же урок, что Set-WakeAttempted).
function Set-RaiseAttempted([hashtable]$State, [string]$Dir, [datetime]$Now) {
    $entry = $State[$Dir]
    if (-not $entry) { return 0 }
    $entry.Restarts = @($entry.Restarts) + $Now
    $entry.AwaitingUp = $true
    if ($entry.GaveUpAt) { $entry.Retries++ }
    return @($entry.Restarts).Count
}
