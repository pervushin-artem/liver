# Экран пульта: таблица -Once и интерактивная таблица, память машины и флота, выбор модели.
# Модуль супервизора Windows: подключается точкой из panel\launch-all.ps1 и держит только
# функции — состояние ($script:… и настройки) заводит launch-all.ps1 до первого вызова.

# Свободная ОЗУ машины. Кэш на 2 секунды: дашборд перерисовывается на КАЖДОЕ
# нажатие стрелки, и без кэша удержание стрелки давало бы шквал запросов к WMI.
function Get-MachineMemoryGb {
    $now = Get-Date
    if ($script:machineMemory -and (($now - $script:machineMemory.CapturedAt).TotalSeconds -lt 2)) {
        return $script:machineMemory
    }
    $os = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
    $script:machineMemory = [pscustomobject]@{
        CapturedAt = $now
        FreeGb     = $(if ($os) { $os.FreePhysicalMemory / 1MB } else { 0 })
        TotalGb    = $(if ($os) { $os.TotalVisibleMemorySize / 1MB } else { 0 })
    }
    return $script:machineMemory
}

function Get-FleetMemoryLine([object[]]$Rows) {
    $totalMb = (@($Rows | ForEach-Object { [int]$_.ПамятьМб }) | Measure-Object -Sum).Sum
    $up = @($Rows | Where-Object { [int]$_.ПамятьМб -gt 0 }).Count
    $machine = Get-MachineMemoryGb
    return (Get-FleetMemoryText ([int]$totalMb) ([double]$machine.FreeGb) ([double]$machine.TotalGb) ([int]$up))
}

# Цвет по остатку ОЗУ, а не по числу агентов: тяжесть машине создаёт нехватка
# памяти, а не количество вкладок.
function Get-FleetMemoryColor([object[]]$Rows) {
    $free = (Get-MachineMemoryGb).FreeGb
    if ($free -lt 4) { return [ConsoleColor]::Red }
    if ($free -lt 8) { return [ConsoleColor]::Yellow }
    return [ConsoleColor]::DarkGray
}

function Get-RowStatusColor($Row) {
    # Секретарь отделён цветом намеренно (просьба оператора 03.09.2026): он
    # единственный, кто пишет ОТ ИМЕНИ человека, и спутать его строку с обычным
    # агентом дороже, чем строку любых двух обычных между собой.
    if ([string]$Row.Kind -eq 'secretary' -and (Test-RowAlive $Row)) { return [ConsoleColor]::Cyan }
    # Остальное — из каталога состояний (consoleColor): разлогин красным, сбой API
    # пурпурным, работа зелёным; тот же каталог даёт тон карточке веб-панели.
    return (Get-AgentStateConsoleColor ([string]$Row.StateCode))
}

function Show-AgentDashboardOnce([object[]]$Rows = @()) {
    if ($Rows.Count -eq 0) { $Rows = @(Get-AgentStatusRows) }
    $down = @($Rows | Where-Object { -not (Test-RowAlive $_) })
    $busy = @($Rows | Where-Object { [string]$_.StateCode -eq 'working' }).Count
    $idle = @($Rows | Where-Object { [string]$_.StateCode -eq 'idle' }).Count
    $stalled = @($Rows | Where-Object { [string]$_.StateCode -eq 'api-stall' }).Count

    Clear-Host
    Write-Host (Get-PanelText 'ps.console.once_title' @{ title = $panelTitle }).ToUpperInvariant() -ForegroundColor Cyan
    Write-Host ((Get-PanelText 'ps.console.once_legend') + "`n") -ForegroundColor DarkGray
    $Rows | Format-Table @{ Name = (Get-PanelText 'ps.col.provider'); Expression = { Get-RowProviderLabel $_ } },
        @{ Name = (Get-PanelText 'ps.col.bot'); Expression = { $_.Бот } },
        @{ Name = (Get-PanelText 'ps.col.role'); Expression = { $_.Роль } },
        @{ Name = (Get-PanelText 'ps.col.model'); Expression = { $_.Модель } },
        @{ Name = (Get-PanelText 'ps.col.status'); Expression = { Get-RowStatusLabel $_ } },
        @{ Name = (Get-PanelText 'ps.col.pid'); Expression = { $_.PID } },
        @{ Name = (Get-PanelText 'ps.col.memory'); Expression = { Format-AgentMemory $_ } },
        @{ Name = (Get-PanelText 'ps.col.action'); Expression = { $_.Действие } } -AutoSize
    Write-Host (Get-FleetMemoryLine $Rows) -ForegroundColor (Get-FleetMemoryColor $Rows)
    $usageLine = Get-SubscriptionUsageLine
    if ($usageLine) { Write-Host $usageLine -ForegroundColor DarkCyan }
    if ($script:configNotice) { Write-Host $script:configNotice -ForegroundColor Yellow }
    Update-AccessGuardLine
    if ($script:accessGuardLine) { Write-Host $script:accessGuardLine -ForegroundColor $(if ($script:accessGuardAlarm) { 'Red' } else { 'DarkYellow' }) }

    if ($down.Count -gt 0) {
        Write-Host (Get-PanelText 'ps.console.closed' @{ agents = (($down | ForEach-Object { '{0}/{1}' -f (Get-RowProviderLabel $_), $_.Бот }) -join ', ') }) -ForegroundColor Red
    }
    else {
        Write-Host (Get-PanelText 'ps.console.all_up_once' @{ count = $Rows.Count; busy = $busy; idle = $idle; stalled = $stalled }) -ForegroundColor Green
    }
}

# Ширина, в которую панель реально может писать. Set-UiLine режет по ней же —
# именно этот обрез и превратил «Действие» в «[Остановить…», когда строка
# переросла окно.
function Get-UiConsoleWidth {
    return [Math]::Max(20, $host.UI.RawUI.WindowSize.Width - 1)
}

function Limit-UiText([string]$Text, [int]$Width) {
    if ($Width -le 0) { return '' }
    if ($Text.Length -le $Width) { return $Text.PadRight($Width) }
    if ($Width -eq 1) { return '…' }
    return ($Text.Substring(0, $Width - 1) + '…')
}

# Кэш отрисованных строк действителен, только пока картинка на экране стоит на
# том же месте. Стоит консоли прокрутиться или окну сменить размер — строки
# уезжают, а кэш продолжает считать старое нарисованным и молча пропускает
# запись. На экране остаётся половина прежней таблицы поверх новой: оператор
# увидел 03.09.2026 две шапки и задвоенный ряд.
#
# Поэтому геометрия проверяется перед каждой отрисовкой, и при её смене кэш
# сбрасывается вместе с экраном — перерисовать целиком дешевле, чем оставить
# человека с двумя таблицами.
function Reset-UiIfMoved {
    $raw = $host.UI.RawUI
    $shape = '{0}x{1}@{2}' -f $raw.WindowSize.Width, $raw.WindowSize.Height, $raw.WindowPosition.Y
    if ($script:uiShape -eq $shape) { return }
    $script:uiShape = $shape
    $script:uiCache = @{}
    $script:uiLineCount = 0
    Clear-Host
}

function Set-UiLine([int]$Line, [string]$Text, [ConsoleColor]$Foreground, [ConsoleColor]$Background) {
    $visible = Limit-UiText $Text (Get-UiConsoleWidth)
    $signature = '{0}|{1}|{2}' -f $Foreground, $Background, $visible
    if ($script:uiCache[$Line] -eq $signature) { return }

    $host.UI.RawUI.CursorPosition = New-Object Management.Automation.Host.Coordinates 0, $Line
    Write-Host $visible -NoNewline -ForegroundColor $Foreground -BackgroundColor $Background
    $script:uiCache[$Line] = $signature
}

function Show-InteractiveDashboard([object[]]$Rows, [int]$SelectedIndex, [string]$Notice = '') {
    if ($script:headless) { return }   # без экрана: статус уходит в runtime\status.json
    Reset-UiIfMoved
    $down = @($Rows | Where-Object { -not (Test-RowAlive $_) })
    $busy = @($Rows | Where-Object { [string]$_.StateCode -eq 'working' }).Count
    $idle = @($Rows | Where-Object { [string]$_.StateCode -eq 'idle' }).Count
    $stalled = @($Rows | Where-Object { [string]$_.StateCode -eq 'api-stall' })
    $outside = @($Rows | Where-Object { $_.ВнеВкладки })
    $line = 0
    $w = Get-DashboardColumnWidths (Get-UiConsoleWidth)

    Set-UiLine $line (Get-PanelText 'ps.console.title' @{ title = $panelTitle }).ToUpperInvariant() Cyan Black; $line++
    Set-UiLine $line (Get-PanelText 'ps.console.legend') DarkGray Black; $line++
    Set-UiLine $line '' Gray Black; $line++
    Set-UiLine $line ('  {0} {1} {2} {3} {4} {5} {6} {7}' -f
        (Limit-UiText (Get-PanelText 'ps.col.provider') $w.Провайдер), (Limit-UiText (Get-PanelText 'ps.col.bot') $w.Бот), (Limit-UiText (Get-PanelText 'ps.col.role') $w.Роль),
        (Limit-UiText (Get-PanelText 'ps.col.model') $w.Модель), (Limit-UiText (Get-PanelText 'ps.col.status') $w.Статус), (Limit-UiText (Get-PanelText 'ps.col.pid') $w.PID),
        (Limit-UiText (Get-PanelText 'ps.col.memory') $w.Память), (Limit-UiText (Get-PanelText 'ps.col.action') $w.Действие)) White Black; $line++
    Set-UiLine $line ('  {0} {1} {2} {3} {4} {5} {6} {7}' -f
        ('-' * $w.Провайдер), ('-' * $w.Бот), ('-' * $w.Роль), ('-' * $w.Модель),
        ('-' * $w.Статус), ('-' * $w.PID), ('-' * $w.Память), ('-' * $w.Действие)) DarkGray Black; $line++

    for ($index = 0; $index -lt $Rows.Count; $index++) {
        $row = $Rows[$index]
        $pointer = $(if ($index -eq $SelectedIndex) { '>' } else { ' ' })
        # Звёздочка = сессия живёт не во вкладке терминала, поэтому её заголовок
        # задаёт сама программа («Claude Code»), а не наш --title.
        $statusText = (Get-RowStatusLabel $row) + $(if ($row.ВнеВкладки) { '*' } else { '' })
        $text = '{0} {1} {2} {3} {4} {5} {6} {7} {8}' -f $pointer,
            (Limit-UiText (Get-RowProviderLabel $row) $w.Провайдер),
            (Limit-UiText ([string]$row.Бот) $w.Бот),
            (Limit-UiText ([string]$row.Роль) $w.Роль),
            (Limit-UiText ([string]$row.Модель) $w.Модель),
            (Limit-UiText $statusText $w.Статус),
            (Limit-UiText ([string]$row.PID) $w.PID),
            (Limit-UiText (Format-AgentMemory $row) $w.Память),
            (Limit-UiText ([string]$row.Действие) $w.Действие)

        if ($index -eq $SelectedIndex) {
            Set-UiLine $line $text Black Cyan
        }
        else {
            Set-UiLine $line $text (Get-RowStatusColor $row) Black
        }
        $line++
    }

    Set-UiLine $line '' Gray Black; $line++
    # Спящий агент — НЕ «закрытый». Пока сна не было, всякий неподнятый агент
    # означал неполадку, и красная строка была уместна. Теперь сон — штатное
    # состояние большинства, и та же строка ежеминутно красным перечисляет
    # исправный флот как аварию. Оператор так и прочитал её — «какие-то красные
    # строчки, разберись».
    $asleep = @($down | Where-Object { [string]$_.StateCode -in @('sleeping', 'sleep-probe-failed') })
    $broken = @($down | Where-Object { [string]$_.StateCode -notin @('sleeping', 'sleep-probe-failed') })

    if ($down.Count -eq 0) {
        Set-UiLine $line (Get-PanelText 'ps.console.all_up' @{ count = $Rows.Count; busy = $busy; idle = $idle; stalled = $stalled.Count }) Green Black; $line++
    }
    else {
        Set-UiLine $line (Get-PanelText 'ps.console.partly_up' @{ up = ($Rows.Count - $down.Count); total = $Rows.Count; busy = $busy; idle = $idle; asleep = $asleep.Count }) Green Black; $line++
        # Красным — только то, что действительно требует человека.
        if ($broken.Count -gt 0) {
            Set-UiLine $line (Get-PanelText 'ps.console.not_up' @{ agents = (($broken | ForEach-Object { Get-PanelText 'ps.console.not_up_item' @{ provider = (Get-RowProviderLabel $_); bot = $_.Бот; status = (Get-RowStatusLabel $_) } }) -join ', ') }) Red Black; $line++
        }
    }
    Set-UiLine $line (Get-FleetMemoryLine $Rows) (Get-FleetMemoryColor $Rows) Black; $line++
    $usageLine = Get-SubscriptionUsageLine
    if ($usageLine) { Set-UiLine $line $usageLine DarkCyan Black; $line++ }
    if ($script:schedulePending.Count -gt 0) {
        Set-UiLine $line (Get-PanelText 'ps.console.schedule_pending' @{ count = $script:schedulePending.Count }) DarkCyan Black; $line++
    }
    $timersLine = Get-PanelTimersLine $script:panelTimersSync
    if ($timersLine) { Set-UiLine $line $timersLine DarkCyan Black; $line++ }
    $keptAwake = @($Rows | Where-Object { [int]$script:sleepState.Timers[[string]$_.Dir].Value.Volatile -gt 0 })
    if ($script:sleepEnabled -and $keptAwake.Count -gt 0) {
        Set-UiLine $line (Get-PanelText 'ps.console.kept_awake' @{ agents = (($keptAwake | ForEach-Object { [string]$_.Бот }) -join ', ') }) DarkCyan Black; $line++
    }
    $exhausted = @($stalled | Where-Object { (Get-WakeAttempts $_.Dir) -ge $wakeMaxAttempts })
    if ($exhausted.Count -gt 0) {
        Set-UiLine $line (Get-PanelText 'ps.console.wake_exhausted' @{ count = $wakeMaxAttempts; agents = (($exhausted | ForEach-Object { [string]$_.Бот }) -join ', ') }) Magenta Black
        $line++
    }
    if ($outside.Count -gt 0) {
        Set-UiLine $line (Get-PanelText 'ps.console.outside_tab' @{ agents = (($outside | ForEach-Object { [string]$_.Бот }) -join ', ') }) Yellow Black
        $line++
    }
    if ($script:accessGuardLine) {
        Set-UiLine $line $script:accessGuardLine $(if ($script:accessGuardAlarm) { [ConsoleColor]::Red } else { [ConsoleColor]::DarkYellow }) Black; $line++
    }
    Set-UiLine $line (Get-PanelText 'ps.console.keys' @{ sleep = $(if ($script:sleepEnabled) { Get-PanelText 'ps.common.on' } else { Get-PanelText 'ps.common.off' }) }) Yellow Black; $line++
    Set-UiLine $line $Notice $(if (Test-PanelErrorText $Notice) { [ConsoleColor]::Red } else { [ConsoleColor]::DarkGray }) Black; $line++

    # Очищаем только хвост от более длинного предыдущего представления.
    while ($line -lt $script:uiLineCount) {
        Set-UiLine $line '' Gray Black
        $line++
    }
    $script:uiLineCount = $line
    $host.UI.RawUI.CursorPosition = New-Object Management.Automation.Host.Coordinates 0, $line
}

function Read-ClaudeModelChoice([object[]]$Rows, [int]$SelectedIndex) {
    Show-InteractiveDashboard $Rows $SelectedIndex (Get-PanelText 'ps.console.model_prompt' @{ choices = (Get-ClaudeModelChoicesText) })
    while ($true) {
        $choiceKey = [string][Console]::ReadKey($true).Key
        if ($choiceKey -eq 'Escape') { return $null }
        $model = Get-ClaudeModelByKey $choiceKey
        if ($model) { return $model }
    }
}
