# Файлы, через которые набор PowerShell узнаёт что-то от своего дочернего процесса: номер, готовность, ответ.
#
#   . (Join-Path $PSScriptRoot 'helpers\ChildText.ps1')
#   $id = [int](Wait-ChildText $pidFile)
#
# «Файл появился» — ещё не «записан»: запись сначала создаёт пустой файл, и обычное чтение в этот миг
# падает «used by another process» или видит пустоту. Журналы процесса читает Read-SharedText.
. (Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'panel\log-file.ps1')

# Дождаться текста в файле и вернуть его; за срок не появился — пустая строка.
function Wait-ChildText([string]$Path, [int]$Seconds = 30) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ($true) {
        if (Test-Path -LiteralPath $Path) {
            $text = Read-SharedText $Path
            if ($text) { return $text }
        }
        if ((Get-Date) -ge $deadline) { return '' }
        Start-Sleep -Milliseconds 100
    }
}
