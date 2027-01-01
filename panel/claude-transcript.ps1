# Где лежит разговор сессии Claude: ~/.claude/projects/<папка>/<id>.jsonl. Один поиск на супервизор
# (agent-status.ps1) и лаунчер (agent-runtime.ps1); то же в ядре — transcriptCopies, newestTranscript и
# createTranscriptFinder (console-core\transcript-activity.mjs).
#
# Имя папки не вычисляем — ищем. Файлов у сессии бывает два: перенос папки панели копирует разговоры в папку
# нового места и оставляет прежние (install\move-app-to-liver.mjs), а пишет Claude Code в один. Разговор — тот,
# что записан последним.
#
# Супервизор помнит все файлы сессии и на каждом проходе берёт из них записанный последним. Папки обходят снова,
# когда в них появился файл (он меняет время записи своей папки), и не реже раза в минуту: отметку не сдвинет
# файл в папке по ссылке, после перевода часов назад, в папке, возвращённой со старым временем. О новой сессии
# поэтому узнают на ближайшем проходе, о новой копии найденного разговора — за десять секунд, в худшем случае —
# через минуту, а агент, чьего транскрипта нет вовсе, обхода на каждом проходе не стоит: отметка на всех одна.
# Время — UTC: местное дважды в год прыгает на час.
$script:transcriptCache = @{}   # каталог агента -> { Root, SessionId, Paths, Stamp, At, CheckedAt }
$script:projectsStamp = $null

# Все файлы сессии; нет ни одного — пусто.
function Get-TranscriptCopies([string]$ProjectsRoot, [string]$SessionId) {
    if ($SessionId -notmatch '^[0-9a-fA-F-]{36}$' -or -not [IO.Directory]::Exists($ProjectsRoot)) { return }
    foreach ($folder in [IO.Directory]::GetDirectories($ProjectsRoot)) {
        $path = [IO.Path]::Combine($folder, "$SessionId.jsonl")
        if ([IO.File]::Exists($path)) { $path }
    }
}

# Записанный последним; в один миг (копия ещё не тронута) — больший; ни одного нет — $null. Недоступный сейчас
# FileInfo называет пропавшим — исключения нет.
function Select-NewestTranscript([string[]]$Paths) {
    $newest = $null
    $found = $null
    foreach ($path in $Paths) {
        $info = [IO.FileInfo]::new($path)
        if (-not $info.Exists) { continue }
        if (-not $newest -or $info.LastWriteTimeUtc -gt $newest.LastWriteTimeUtc -or ($info.LastWriteTimeUtc -eq $newest.LastWriteTimeUtc -and $info.Length -gt $newest.Length)) { $newest = $info; $found = $path }
    }
    return $found
}

# Позднейшее время записи папок проектов; не чаще раза в секунду.
function Get-ProjectsStamp([string]$ProjectsRoot) {
    $now = [DateTime]::UtcNow
    $known = $script:projectsStamp
    if ($known -and $known.Root -eq $ProjectsRoot -and [Math]::Abs(($now - $known.At).TotalSeconds) -lt 1) { return $known.Value }
    $value = [DateTime]::MinValue
    if ([IO.Directory]::Exists($ProjectsRoot)) {
        foreach ($folder in [IO.Directory]::GetDirectories($ProjectsRoot)) {
            try { $at = [IO.Directory]::GetLastWriteTimeUtc($folder) } catch { continue }   # папку закрыли или убрали посреди обхода
            if ($at -gt $value) { $value = $at }
        }
    }
    $script:projectsStamp = @{ Root = $ProjectsRoot; At = $now; Value = $value }
    return $value
}

# Транскрипт сессии агента (session.id его каталога) или $null.
function Find-AgentTranscript([string]$Dir, [string]$ProjectsRoot) {
    $sessionFile = Join-Path $Dir 'session.id'
    if (-not [IO.File]::Exists($sessionFile)) { return $null }
    $sessionId = ([IO.File]::ReadAllText($sessionFile)).Trim()
    $now = [DateTime]::UtcNow
    $known = $script:transcriptCache[$Dir]
    if ($known -and $known.SessionId -eq $sessionId -and $known.Root -eq $ProjectsRoot -and $now -ge $known.At -and ($now - $known.At).TotalSeconds -lt 60) {
        $path = Select-NewestTranscript $known.Paths
        # Был и пропал — искать сразу: разговор переехал в другую папку.
        if ($path -or $known.Paths.Count -eq 0) {
            # У найденного новую копию высматривают не чаще: спешить некуда, а отметка стоит взгляда на каждую папку.
            if ($path -and ($now - $known.CheckedAt).TotalSeconds -lt 10) { return $path }
            if ($known.Stamp -eq (Get-ProjectsStamp $ProjectsRoot)) { $known.CheckedAt = $now; return $path }
        }
    }
    # Отметка — до поиска: файл, появившийся между ними, найдёт сам поиск.
    $stamp = Get-ProjectsStamp $ProjectsRoot
    $paths = @(Get-TranscriptCopies $ProjectsRoot $sessionId)
    # Папка записана только что — второй файл мог лечь в тот же отсчёт времени: такой отметке не верят.
    if (($now - $stamp).TotalSeconds -le 2) { $stamp = $null }
    $script:transcriptCache[$Dir] = @{ Root = $ProjectsRoot; SessionId = $sessionId; Paths = $paths; Stamp = $stamp; At = $now; CheckedAt = $now }
    return (Select-NewestTranscript $paths)
}
