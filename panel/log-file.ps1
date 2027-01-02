# Журналы панели на Windows: тот же предел и та же ротация, что в console-core\log-file.mjs, —
# журнал больше предела уходит в <файл>.1 (прежний .1 пропадает), замок ротации — общий файл
# <файл>.rotate.lock: launch.log и историю агента пишут и сценарии, и Node.
#
#   Add-LogText $path $text         # дописать (с ротацией); не вышло — исключение
#   Limit-LogFile $path             # перед записью: журнал дописывает сам вызывающий
#   Read-SharedText $path $from     # прочитать журнал, в который пишет другой процесс
#   Invoke-LoggedProgram node @(…) -ErrorLog $log -OutLog $out   # вывод программы — в журналы
#
# Перенаправление `2>> $log` держит файл открытым, пока программа работает, и ротировать его в это
# время нельзя: у программы, которая живёт неделями, журнал рос бы без предела.

function Limit-LogFile([string]$Path, [long]$MaxBytes = 1MB) {
    try {
        if (-not [IO.File]::Exists($Path) -or (New-Object IO.FileInfo $Path).Length -le $MaxBytes) { return }
        $lockPath = "$Path.rotate.lock"
        # Замок Node, упавшего посреди ротации; свой удаляет сама система (DeleteOnClose).
        if ([IO.File]::Exists($lockPath) -and ([DateTime]::UtcNow - [IO.File]::GetLastWriteTimeUtc($lockPath)).TotalSeconds -gt 60) { [IO.File]::Delete($lockPath) }
        $lock = New-Object IO.FileStream($lockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None, 1, [IO.FileOptions]::DeleteOnClose)
        try {
            if ((New-Object IO.FileInfo $Path).Length -le $MaxBytes) { return }
            # Replace — одним действием: журнал занят — прежняя часть остаётся на месте.
            if ([IO.File]::Exists("$Path.1")) { [IO.File]::Replace($Path, "$Path.1", [NullString]::Value, $true) }
            else { [IO.File]::Move($Path, "$Path.1") }
        }
        finally { $lock.Dispose() }
    }
    catch { }   # журнал держат открытым или его ротирует другой процесс: повторит следующая запись
}

# Дописать текст одним действием: журнал в этот же миг дописывает другой процесс (Node или сценарий) —
# его строка не затирается. AppendAllText так не может: файл он открывает, запрещая чужую запись, и
# из двух пишущих разом один получал отказ. Файл на миг держит антивирус — короткий повтор.
function Add-LogText([string]$Path, [string]$Text, [long]$MaxBytes = 1MB) {
    Limit-LogFile $Path $MaxBytes
    $bytes = (New-Object Text.UTF8Encoding $false).GetBytes($Text)
    for ($attempt = 1; ; $attempt++) {
        try {
            $stream = New-Object IO.FileStream($Path, [IO.FileMode]::Append, [Security.AccessControl.FileSystemRights]::AppendData,
                ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete), 4096, [IO.FileOptions]::None)
            try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
            return
        }
        catch { if ($attempt -ge 5) { throw } }   # занят — ещё раз
        Start-Sleep -Milliseconds 15
    }
}

# Текст файла, который в этот миг пишет другой процесс, с байта $From. ReadAllText, ReadAllLines и
# ReadAllBytes так не могут: они запрещают чужую запись, и открытый на запись журнал отвечает
# «used by another process». Файла нет — исключение, как у них.
function Read-SharedText([string]$Path, [long]$From = 0) {
    $stream = New-Object IO.FileStream($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
    try {
        if ($From -ge $stream.Length) { return '' }
        [void]$stream.Seek([Math]::Max([long]0, $From), [IO.SeekOrigin]::Begin)
        return (New-Object IO.StreamReader($stream, [Text.Encoding]::UTF8)).ReadToEnd()
    }
    finally { $stream.Dispose() }
}

# Строки программы из конвейера: stderr (ErrorRecord) — в ErrorLog, остальное — в OutLog.
function Write-ProgramLog([string]$ErrorLog, [string]$OutLog) {
    process {
        # Пустая строка stderr у ErrorRecord печатается именем исключения, поэтому текст — из него самого.
        if ($_ -is [Management.Automation.ErrorRecord]) { $path = $ErrorLog; $line = $_.Exception.Message }
        else { $path = $OutLog; $line = "$_" }
        try { Add-LogText $path ($line + [Environment]::NewLine) }
        catch { }   # журнал занят или диск полон: программа важнее своей строки в журнале
    }
}

# Выполнить программу, её вывод — в журналы. Node пишет в UTF-8, а PowerShell 5.1 читает вывод
# программы в кодировке консоли: без переключения русская строка в журнале была бы нечитаемой.
function Invoke-LoggedProgram([string]$Program, [string[]]$Arguments, [string]$ErrorLog, [string]$OutLog) {
    $saved = $null
    try { $saved = [Console]::OutputEncoding; [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false }
    catch { }   # консоли нет: строки латиницей всё равно целы
    try { & $Program @Arguments 2>&1 | Write-ProgramLog -ErrorLog $ErrorLog -OutLog $OutLog }
    finally { if ($saved) { try { [Console]::OutputEncoding = $saved } catch { <# консоль уже закрыта #> } } }
}
