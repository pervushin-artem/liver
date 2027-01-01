# Чтение файла, который пишет другой процесс: журнал, номер процесса, ответ. [IO.File]::ReadAllText открывает его
# без доступа на запись для других и, пока писатель держит файл, падает; «файл есть» ещё не значит «записан».
# Отсюда читают всё, что пишет процесс, который ещё работает или только что вышел.

# Текст файла; нет его, он занят или пуст — ждать до $WaitSeconds и вернуть, что есть ('' — ничего).
function Read-LiveText([string]$Path, [double]$WaitSeconds = 0) {
    $deadline = [DateTime]::UtcNow.AddSeconds($WaitSeconds)
    while ($true) {
        $text = ''
        $stream = $null
        try {
            $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]'ReadWrite, Delete')
            $text = (New-Object IO.StreamReader($stream, [Text.Encoding]::UTF8)).ReadToEnd()
        }
        catch { $text = '' }   # ещё нет или занят целиком: прочтёт следующий проход
        finally { if ($stream) { $stream.Dispose() } }
        if ($text -or [DateTime]::UtcNow -ge $deadline) { return $text }
        Start-Sleep -Milliseconds 50
    }
}
