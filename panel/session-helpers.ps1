# Помощники сессии Claude Code (инструмент Agent): работают ли они сейчас. Близнец
# console-core\session-helpers.mjs (там же — зачем и откуда журналы); равенство держит
# tests\fixtures\supervisor-parity\claude-helpers. Читает журналы agent-activity.ps1, числа —
# sleep.helperQuietMinutes и helperHandoffSeconds в supervisor-policy.json (Get-SupervisorPolicy, agent-status.ps1).

$script:helperSessions = @{}   # транскрипт -> { Dirs, Files, Main, StartedAt, ScannedAt, LookedAt, Working }

# Держит ли помощник, чей журнал прочитан ($Seen — Get-TranscriptState), свою сессию: его ход идёт, начат
# нынешним процессом и не завис; или он только что закончил, а сессия ($MainAt — её последнее сообщение)
# об этом ещё не записала. Время — UTC, $null — неизвестно.
function Test-HelperHolds($Seen, $StartedAt, $MainAt, [datetime]$Now) {
    $policy = (Get-SupervisorPolicy).sleep
    $changed = $Seen.Changed.ToUniversalTime()
    if ($Seen.Activity.Busy) {
        $at = $(if ($Seen.Activity.At) { $Seen.Activity.At } else { $changed })
        return (-not ($StartedAt -and $at -lt $StartedAt) -and ($Now - $at).TotalMinutes -lt [double]$policy.helperQuietMinutes)
    }
    $at = $(if ($Seen.LastMessage) { $Seen.LastMessage.ToUniversalTime() } else { $changed })
    return (-not ($StartedAt -and $at -lt $StartedAt) -and ($Now - $at).TotalSeconds -lt [double]$policy.helperHandoffSeconds -and (-not $MainAt -or $at -gt $MainAt))
}

# Время записи папки или журнала; не узнать (закрыты, убраны посреди обхода) — $null, как mtimeOf близнеца.
function Get-HelperPathTime([string]$Path) {
    try { return [IO.File]::GetLastWriteTimeUtc($Path) } catch { return $null }
}

# Папки помощников (время записи каждой) и журналы, которые ещё могут быть живы. Папка не читается — в ней
# помощников не видно, остальные обходятся как обычно.
function Find-HelperFiles([string]$Root, [datetime]$Now) {
    $quiet = [double](Get-SupervisorPolicy).sleep.helperQuietMinutes
    $dirs = @{}
    $files = New-Object System.Collections.ArrayList
    $level = @($Root)
    for ($depth = 1; $depth -le 3 -and $level.Count; $depth++) {   # subagents\workflows\<запуск>
        $next = @()
        foreach ($dir in $level) {
            # До чтения: появившееся между ними увидит следующая сверка. Папки нет — её время 1601 год.
            $dirs[$dir] = Get-HelperPathTime $dir
            if (-not [IO.Directory]::Exists($dir)) { continue }
            try {
                $found = [IO.Directory]::GetFiles($dir, 'agent-*.jsonl')
                $next += [IO.Directory]::GetDirectories($dir)
            }
            catch { continue }
            foreach ($path in $found) {
                $at = Get-HelperPathTime $path
                if ($at -and ($Now - $at).TotalMinutes -lt $quiet) { [void]$files.Add($path) }
            }
        }
        $level = @($next)
    }
    return @{ Dirs = $dirs; Files = $files }
}

# Держат ли помощники сессию с транскриптом $Transcript, чей процесс запущен в $StartedAt ($null — неизвестно).
# Смотрят не чаще раза в пять секунд, а папки обходят, когда в них или в самой сессии что-то изменилось, и раз
# в минуту: прежний помощник, которого продолжили, время своей папки не сдвигает.
function Test-SessionHelpersWorking([string]$Transcript, $StartedAt = $null) {
    try { $main = Get-TranscriptState $Transcript } catch { $main = $script:transcriptStates[$Transcript] }   # занят — что знали
    if (-not $main) { return $false }
    $now = [DateTime]::UtcNow
    $started = $(if ($StartedAt) { ([datetime]$StartedAt).ToUniversalTime() } else { $null })
    $entry = $script:helperSessions[$Transcript]
    $same = $entry -and [object]::ReferenceEquals($entry.Main, $main) -and $entry.StartedAt -eq $started -and $now -ge $entry.LookedAt
    if ($same -and ($now - $entry.LookedAt).TotalSeconds -lt 5) { return $entry.Working }
    if ($same) {
        $same = ($now - $entry.ScannedAt).TotalSeconds -lt 60
        foreach ($dir in $entry.Dirs.Keys) { if ((Get-HelperPathTime $dir) -ne $entry.Dirs[$dir]) { $same = $false } }
    }
    if (-not $same) {
        # Сессии сменяются, а супервизор живёт неделями: прежние не копятся.
        if (-not $entry -and $script:helperSessions.Count -ge 1000) { $script:helperSessions.Clear() }
        $entry = Find-HelperFiles ([IO.Path]::Combine(($Transcript -replace '\.jsonl$', ''), 'subagents')) $now
        $entry.Main = $main
        $entry.StartedAt = $started
        $entry.ScannedAt = $now
        $script:helperSessions[$Transcript] = $entry
    }
    $mainAt = $(if ($main.LastMessage) { $main.LastMessage.ToUniversalTime() } else { $null })
    $entry.LookedAt = $now
    $entry.Working = $false
    foreach ($path in $entry.Files) {
        try { $seen = Get-TranscriptState $path }
        catch {
            $seen = $script:transcriptStates[$path]
            if (-not $seen) { $entry.Working = $true; break }   # занят, а записан недавно: «никто не работает» было бы догадкой
        }
        if ($seen -and (Test-HelperHolds $seen $started $mainAt $now)) { $entry.Working = $true; break }
    }
    return $entry.Working
}

# Можно ли набрать текст в консоль агента: он простаивает или только ждёт помощников — сам он ввод принимает
# (takesInput в session-helpers.mjs).
function Test-RowTakesInput($Row) {
    return ([string]$Row.StateCode -eq 'idle' -or ([string]$Row.StateCode -eq 'working' -and [bool]$Row.Helpers))
}
