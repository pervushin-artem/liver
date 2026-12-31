# Наборы, которым нужен ответ решателя на Node (panel\supervisor-shadow.ps1): супервизор берёт его на тике,
# набор — здесь, теми же тиками. Не пришёл за срок — набор увидит это по счётчику проходов.
function Wait-ShadowAnswer([int]$Seconds = 60) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ($script:shadow.WaitingSince -and (Get-Date) -lt $deadline) {
        Receive-ShadowAnswer
        if ($script:shadow.WaitingSince) { Start-Sleep -Milliseconds 20 }
    }
}
