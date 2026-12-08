# Каталоги модулей PowerShell 7 в PSModulePath — убрать, если скрипт идёт в Windows PowerShell 5.1.
#
# PowerShell 7 (pwsh) дописывает в PSModulePath свои каталоги. Запусти из него что-то
# промежуточное (node, cmd), а оттуда powershell.exe — и 5.1 найдёт первым модуль
# Microsoft.PowerShell.Security от PowerShell 7, который загрузить не может:
# ConvertTo-SecureString, ConvertFrom-SecureString, Get-Acl, Set-Acl падают с «команда
# найдена в модуле, но модуль не удалось загрузить». Так на чистом раннере GitHub
# Actions не шифровался и не читался токен DPAPI.
#
# Автозагрузка модулей читает $env:PSModulePath в момент первого вызова команды,
# поэтому подключать этот файл нужно ДО первой такой команды. Путь 5.1 —
# ...\WindowsPowerShell\... — под шаблон не попадает. Парная защита со стороны node —
# console-core/winps.mjs (запуская powershell.exe, node вовсе не передаёт PSModulePath).
#
# Единственное действие при загрузке — правка $env:PSModulePath этого процесса и
# его детей; в PowerShell 7 файл ничего не делает.

function Get-DesktopModulePath([string]$Value) {
    $kept = @(($Value -split ';') | Where-Object { $_ -and $_.TrimEnd('\') -notmatch '\\PowerShell(\\7[^\\]*)?\\Modules$' })
    return ($kept -join ';')
}

if ($PSVersionTable.PSEdition -ne 'Core' -and $env:PSModulePath) {
    $env:PSModulePath = Get-DesktopModulePath $env:PSModulePath
}
