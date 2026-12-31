# Ненайденная команда роняет набор PowerShell. Без $ErrorActionPreference = 'Stop' вызов функции, которой нет,
# печатает ошибку и идёт дальше, а в try — уходит в catch проверяемого кода: набор зелёный, хотя
# настоящая функция не вызывалась ни разу. Первая строка каждого набора (сверяет tests\test-code-standard.mjs):
#
#   . (Join-Path $PSScriptRoot 'helpers\StrictCommands.ps1')
#
# Ненайденное копится и печатается сразу; в конце процесс выходит с кодом 1, что бы ни вернул набор.
# Команды, которых набор лишает себя нарочно (нет node в PATH), — в $global:expectedMissingCommands.
# Держит правило tests\Test-StrictCommands.ps1.

$global:missingCommands = @{}
$global:expectedMissingCommands = @()

$ExecutionContext.InvokeCommand.CommandNotFoundAction = {
    param($Name, $Lookup)
    $name = [string]$Name
    if ($global:expectedMissingCommands -contains $name -or $global:missingCommands.ContainsKey($name)) { return }
    # Слово без дефиса PowerShell сперва ищет как «get-слово» — это тот же вызов, само слово придёт следом.
    if ($name -cmatch '^get-[^-]+$') { return }
    $caller = @(Get-PSCallStack | Select-Object -Skip 1 | Where-Object { $_.ScriptName })[0]
    # Get-Command зовёт сюда же, но это вопрос «есть ли команда», а не вызов.
    if ($caller -and $caller.Position.Text -match '\bGet-Command\b') { return }
    $global:missingCommands[$name] = $true
    [Console]::Out.WriteLine(('  ПРОВАЛ команда не найдена: {0} ({1})' -f $name, $(if ($caller) { '{0}, {1}' -f $caller.Command, $caller.Location } else { '-' })))
}

$null = Register-EngineEvent -SourceIdentifier ([Management.Automation.PSEngineEvent]::Exiting) -Action {
    if ($global:missingCommands.Count -eq 0) { return }
    [Console]::Out.WriteLine(('ПРОВАЛ набора: не найдены команды — {0}' -f (@($global:missingCommands.Keys | Sort-Object) -join ', ')))
    [Console]::Out.Flush()
    [Environment]::Exit(1)
}
