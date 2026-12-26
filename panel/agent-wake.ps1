# Решение «кого будить» — отдельно от самого пробуждения.
#
# Вынесено из launch-all.ps1 по той же причине, что и разбор транскрипта: логику надо
# уметь проверять исполнением, а launch-all.ps1 при загрузке ПОДНИМАЕТ агентов. Здесь
# только функции и никаких действий: решение возвращается списком, инъекцию в консоль
# выполняет вызывающий.
#
# Инцидент 08–11.08.2026 (32 653 записи об ошибке за трое суток, до 14 пробуждений в
# минуту) вскрыл два независимых дефекта, и оба закрываются здесь:
#
#   1. Панель будила разлогиненную сессию. Пробуждение при слетевшей авторизации не
#      может помочь: агент упирается в ту же стену, дописывает новую ошибку и жжёт
#      контекст. Нужен вход в аккаунт руками — то есть оператор, а не будильник.
#
#   2. Лимит «3 попытки» не ограничивал ничего. Эпизод определялся ВРЕМЕНЕМ записи об
#      ошибке: каждая новая ошибка давала новое время → панель считала это новым
#      случаем → счётчик обнулялся → цикл без конца. Лимит выглядел защитой, а работал
#      как счётчик попыток внутри одной итерации бесконечного цикла.
#
# Теперь эпизод — это НЕПРЕРЫВНАЯ ПОЛОСА сбоя: состояние живёт, пока агент не ожил
# (в транскрипте появилась содержательная запись, Stall стал пуст), и только тогда
# счётчик сбрасывается.
#
# Разлогин будится, только когда вход восстановлен: файл входа Claude записан позже
# ошибки в транскрипте (Test-LoginRenewedAfter). Тогда это обычный обрыв — те же три
# попытки и пауза; иначе после нового входа агент так и стоял бы, забыв задачу. Новая
# ошибка входа после пробуждения позже файла входа — снова «не восстановлен», будить
# перестаём сами собой.

# Время записи файла входа Claude (UTC) или $null. Папка — CLAUDE_CONFIG_DIR или ~\.claude.
function Get-ClaudeLoginAt {
    $dir = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $env:USERPROFILE '.claude' }
    $file = Join-Path $dir '.credentials.json'
    try { return (Get-Item -LiteralPath $file -ErrorAction Stop).LastWriteTimeUtc } catch { return $null }
}

# Вход восстановлен: файл входа записан позже метки ошибки (ISO из транскрипта).
# Неизвестное время ошибки или входа — «не восстановлен».
function Test-LoginRenewedAfter([string]$Stall, $LoginAt) {
    if (-not $LoginAt) { return $false }
    $at = [DateTimeOffset]::MinValue
    if (-not [DateTimeOffset]::TryParse($Stall, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeUniversal, [ref]$at)) { return $false }
    return ([datetime]$LoginAt).ToUniversalTime() -gt $at.UtcDateTime
}

function Resolve-AgentWakePlan {
    <#
    .SYNOPSIS
    Кого будить на этом тике. Мутирует $State (счётчики попыток), возвращает решение.

    .OUTPUTS
    pscustomobject: Wake — строки к пробуждению; Skipped — почему пропустили остальных
    (для строки уведомления в панели).
    #>
    param(
        [object[]]$Rows,
        [hashtable]$State,
        [datetime]$Now,
        [int]$MaxAttempts = 3,
        [int]$CooldownSeconds = 90,
        $LoginAt = $null
    )

    $wake = @()
    $skipped = @()

    # Агент ожил — полоса сбоя кончилась, счётчик обнуляется. Это ЕДИНСТВЕННОЕ место
    # сброса: любой сброс «по новой ошибке» вернул бы бесконечный цикл.
    foreach ($row in @($Rows | Where-Object { -not $_.ApiStall })) {
        if ($State.ContainsKey([string]$row.Dir)) { $State.Remove([string]$row.Dir) }
    }

    foreach ($row in @($Rows | Where-Object { $_.ApiStall })) {
        $dir = [string]$row.Dir

        if ([string]$row.StallKind -eq 'auth' -and -not (Test-LoginRenewedAfter ([string]$row.ApiStall) $LoginAt)) {
            # Счётчик намеренно НЕ трогаем: разлогин не «попытка», а стоп-состояние.
            $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'auth' }
            continue
        }
        # Лимит подписки до срока — тоже стоп: будить бесполезно, попытки не тратятся.
        # Срок прошёл (LimitActive снят) — обычный обрыв, агент проснётся и продолжит.
        if ([string]$row.StallKind -eq 'limit' -and $row.LimitActive) {
            $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'limit' }
            continue
        }

        # Имя ЛОКАЛЬНОЙ переменной не должно совпадать с параметром $State: PowerShell
        # не различает регистр, и присваивание pscustomobject в параметр [hashtable]
        # падает приведением типа. Поймано прогоном теста, а не чтением.
        $entry = $State[$dir]
        if (-not $entry) {
            $entry = [pscustomobject]@{ Episode = [string]$row.ApiStall; Attempts = 0; LastAttempt = $null }
            $State[$dir] = $entry
        }

        if ([int]$entry.Attempts -ge $MaxAttempts) {
            $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'exhausted' }
            continue
        }
        if ($entry.LastAttempt -and (($Now - $entry.LastAttempt).TotalSeconds -lt $CooldownSeconds)) {
            $skipped += [pscustomobject]@{ Dir = $dir; Reason = 'cooldown' }
            continue
        }

        $wake += $row
    }

    return [pscustomobject]@{ Wake = @($wake); Skipped = @($skipped) }
}

# Отметить состоявшуюся попытку. Отдельно от решения: попытка засчитывается по факту
# отправки, а не по намерению — если инъекция упала, счётчик всё равно двигается
# (иначе упавший будильник крутился бы вечно), но это видно в тексте уведомления.
function Set-WakeAttempted {
    param(
        [hashtable]$State,
        [string]$Dir,
        [datetime]$Now
    )
    $entry = $State[$Dir]
    if (-not $entry) { return 0 }
    $entry.Attempts = [int]$entry.Attempts + 1
    $entry.LastAttempt = $Now
    return [int]$entry.Attempts
}
