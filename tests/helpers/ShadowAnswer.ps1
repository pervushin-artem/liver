# Наборы, которым нужен ответ решателя на Node (panel\supervisor-shadow.ps1): супервизор берёт его на тике,
# набор — здесь, теми же тиками. Не пришёл за срок — набор увидит это по счётчику проходов.
function Wait-ShadowAnswer([int]$Seconds = 60) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ($script:shadow.WaitingSince -and (Get-Date) -lt $deadline) {
        Receive-ShadowAnswer
        if ($script:shadow.WaitingSince) { Start-Sleep -Milliseconds 20 }
    }
}

# Проход строк цикла launch-all.ps1 при $script:nodeDecides.Rows: спросить решателя, дождаться, построить.
function Get-AheadRows([int]$Seconds = 60) {
    $script:shadow.AheadSeconds = $Seconds
    $due = Get-Date
    while (Test-NodeRowsAwaited $due) { Start-Sleep -Milliseconds 20 }
    if (-not (Get-NodeRows)) { $script:processSnapshot = $null }
    return @(Get-AgentStatusRows)
}
