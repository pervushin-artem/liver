# Правила подъёма упавшего — одни для сторожа секретарей (Invoke-SecretaryWatch) и для подъёма ради принятой
# работы (Invoke-PendingWorkWake). Те же, что у службы Linux и macOS (console-core/service/restart-policy.mjs),
# числа — restart в console-core\supervisor-policy.json:
#   - выдержка перед подъёмом растёт: 1, 5, 15 минут от момента, когда падение замечено;
#   - третий подъём за час — последний: следующее падение в том же часе останавливает подъёмы, строка
#     становится «ПАДАЕТ» и зовёт человека. Бесконечный круг прятал бы поломку за видимостью работы;
#   - сдавшись, ждут человека (или пока агент не оживёт), а не пока попытки выйдут из часового окна.
# Здесь только решения; запускает вызывающий. $State — его память: каталог агента -> запись.

# Сдались ли: строка тогда «ПАДАЕТ», а не «упал».
function Test-RaiseGaveUp([hashtable]$State, [string]$Dir) {
    $entry = $State[$Dir]
    return [bool]($entry -and $entry.GaveUp)
}

# Чем неживой агент отличается от спящего: 'crash-loop' — сдались, 'crashed' — поднимали, а он снова лежит;
# пусто — подъёмов не было или после них он работал.
function Get-RaiseStateCode([hashtable]$State, [string]$Dir) {
    $entry = $(if ($State) { $State[$Dir] })
    if (-not $entry) { return '' }
    if ($entry.GaveUp) { return 'crash-loop' }
    return $(if (@($entry.Restarts).Count -gt 0 -and $entry.DownSince) { 'crashed' } else { '' })
}

function Reset-RaiseMemory([hashtable]$State, [string]$Dir) {
    if ($State.ContainsKey($Dir)) { $State.Remove($Dir) }
}

function Resolve-RaisePlan {
    <#
    .SYNOPSIS
    Кого поднимать на этом тике. Мутирует $State, возвращает решение.

    .DESCRIPTION
    Строка: Dir, ProcessId (>0 — служба жива), StateCode ('manual' — тоже жива, запущена вручную), OperatorStopped, Disabled.

    .OUTPUTS
    Revive — строки к подъёму; GaveUp — кто сдался ИМЕННО на этом тике (для журнала,
    один раз); Recovered — кто снова жив после подъёма; Skipped — остальные
    неживые с причиной. -FirstAtOnce — первый подъём без выдержки: агент не упал, его ждёт работа. Не заданные выдержки, предел и окно — из restart в
    console-core\supervisor-policy.json (Get-SupervisorPolicy).
    #>
    param(
        [object[]]$Rows,
        [hashtable]$State,
        [datetime]$Now,
        [int[]]$BackoffMinutes = @(),
        [int]$MaxRestarts = 0,
        [int]$WindowMinutes = 0,
        [switch]$FirstAtOnce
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

        # Решение оператора сильнее правил: остановленного не поднимаем и не помним.
        if ($row.OperatorStopped) { Reset-RaiseMemory $State $dir; $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'operator-stop' }; continue }
        if ($row.Disabled) { Reset-RaiseMemory $State $dir; $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'disabled' }; continue }
        # Лаунчер такого не поднимет; подъём не засчитывается, отсчёт выдержки идёт.
        if ([string]$row.StateCode -eq 'access-blocked') { $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'access' }; continue }
        # Без токена служба не встанет: подъёмы по кругу довели бы до «ПАДАЕТ». Появился — поднимет обычная выдержка.
        if ([string]$row.StateCode -eq 'need-token') { $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'token' }; continue }
        # Вкладка уже открыта (кнопкой, стартом или прошлым подъёмом) — ждём её.
        if ([string]$row.StateCode -eq 'starting') { $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'starting' }; continue }

        if (-not $entry) {
            $entry = [pscustomobject]@{ DownSince = $(if ($FirstAtOnce) { $Now.AddDays(-1) }); Restarts = @(); AwaitingUp = $false; GaveUp = $false }
            $State[$dir] = $entry
        }
        # Подъём, после которого служба так и не ожила, — тоже падение: отсчёт заново.
        if (-not $entry.DownSince -or $entry.AwaitingUp) { $entry.DownSince = $Now; $entry.AwaitingUp = $false }
        $entry.Restarts = @($entry.Restarts | Where-Object { ($Now - $_).TotalMinutes -lt $WindowMinutes })

        $done = $entry.Restarts.Count
        if ($entry.GaveUp -or $done -ge $MaxRestarts) {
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
function Set-RaiseAttempted([hashtable]$State, [string]$Dir, [datetime]$Now) {
    $entry = $State[$Dir]
    if (-not $entry) { return 0 }
    $entry.Restarts = @($entry.Restarts) + $Now
    $entry.AwaitingUp = $true
    return @($entry.Restarts).Count
}

