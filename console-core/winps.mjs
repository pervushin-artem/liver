// Окружение для дочернего Windows PowerShell (powershell.exe, версия 5.1).
//
// PowerShell 7 (pwsh) кладёт в PSModulePath свои каталоги модулей. Запусти из него
// node, а из node — powershell.exe, и 5.1 унаследует чужие пути: первым находится
// модуль Microsoft.PowerShell.Security от PowerShell 7, загрузить его 5.1 не может —
// и ConvertTo-SecureString, ConvertFrom-SecureString, Get-Acl, Set-Acl падают с
// «команда найдена в модуле, но модуль не удалось загрузить». Так на чистой машине
// GitHub Actions (шаг с shell: pwsh) не шифровался токен Codex (DPAPI): node там
// запущен из pwsh, а powershell.exe — из node.
//
// Поэтому каждому powershell.exe, который запускает node, — окружение без
// PSModulePath: 5.1 соберёт свой список по умолчанию. Парная защита в самих
// скриптах — panel/desktop-modules.ps1 (если их запустили из pwsh напрямую).

/** Копия окружения без PSModulePath (в любом регистре имени). */
export function windowsPowerShellEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== "PSMODULEPATH"));
}
