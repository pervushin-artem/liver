# Отметка «остановлен человеком» — operator-stop.json в каталоге агента, одна на все системы: у службы Linux
# и macOS — console-core/service/operator-stop.mjs. На диске, а не в памяти: решение человека обязано
# пережить перезапуск супервизора. Секретарь с ней — «в резерве», его не поднимает никто, пока не
# запустят. Агент Claude или Codex с ней лежит, и работа, принятая до остановки, его не поднимает
# (решает ядро — agent-work.mjs); поднимают новое сообщение, срок таймера или задания и «Запустить».
# Ставит решение человека (Set-AgentOperatorIntent), снимает любой подъём (Start-AgentFromRow).
# Сон и пауза агентов Claude и Codex не отмечают.
function Get-AgentStopMarkPath([string]$Dir) { return (Join-Path $Dir 'operator-stop.json') }

function Test-AgentOperatorStop([string]$Dir) {
    if (-not $Dir) { return $false }
    return [IO.File]::Exists((Get-AgentStopMarkPath $Dir))
}

function Set-AgentOperatorStop([string]$Dir, [datetime]$Now = (Get-Date)) {
    $body = ConvertTo-Json -Compress -InputObject ([ordered]@{ stoppedAt = $Now.ToString('o'); by = 'operator' })
    [void][IO.Directory]::CreateDirectory($Dir)   # ещё ни разу не запускавшийся
    [IO.File]::WriteAllText((Get-AgentStopMarkPath $Dir), $body, (New-Object Text.UTF8Encoding $false))
}

function Clear-AgentOperatorStop([string]$Dir) {
    $path = Get-AgentStopMarkPath $Dir
    if ([IO.File]::Exists($path)) { [IO.File]::Delete($path) }
}

