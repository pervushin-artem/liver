# Журналы панели на Windows: тот же предел и та же ротация, что в console-core\log-file.mjs, —
# журнал больше предела уходит в <файл>.1 (прежний .1 пропадает), замок ротации — общий файл
# <файл>.rotate.lock: launch.log и историю агента пишут и сценарии, и Node.
#
#   Limit-LogFile $path             # перед записью: журнал дописывает сам вызывающий
#   node … 2>&1 | Write-ProgramLog -ErrorLog $log -OutLog $out   # вывод программы — в журналы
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

# Строки программы из конвейера: stderr (ErrorRecord) — в ErrorLog, остальное — в OutLog.
function Write-ProgramLog([string]$ErrorLog, [string]$OutLog) {
    process {
        # Пустая строка stderr у ErrorRecord печатается именем исключения, поэтому текст — из него самого.
        if ($_ -is [Management.Automation.ErrorRecord]) { $path = $ErrorLog; $line = $_.Exception.Message }
        else { $path = $OutLog; $line = "$_" }
        Limit-LogFile $path
        try { [IO.File]::AppendAllText($path, $line + [Environment]::NewLine, (New-Object Text.UTF8Encoding $false)) }
        catch { }   # журнал занят или диск полон: программа важнее своей строки в журнале
    }
}
