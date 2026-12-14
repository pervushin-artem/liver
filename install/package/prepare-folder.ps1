# Папка Liver для установочного файла Windows: создать и закрыть от других пользователей
# компьютера (в ней будут токены и переписка). Права администратора спрашиваются, только
# если без них папку не создать. Правила те же, что в install\install.mjs: createWithAdmin и
# closeFromOthers, — их сверяет tests/test-package.mjs.
param([Parameter(Mandatory = $true)][string]$Path, [string]$Sid, [switch]$Elevated)
$ErrorActionPreference = 'Stop'
try {
    if (Test-Path -LiteralPath $Path) { exit 0 }
    if (-not $Sid) { $Sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value }
    if ($Sid -notmatch '^S-1-[\d-]+$') { throw 'no SID' }
    try { New-Item -ItemType Directory -Path $Path | Out-Null }
    catch {
        if ($Elevated) { throw }
        $arguments = '-NoProfile -ExecutionPolicy Bypass -File "{0}" -Path "{1}" -Sid {2} -Elevated' -f $PSCommandPath, $Path.TrimEnd('\'), $Sid
        $process = Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList $arguments
        exit $process.ExitCode
    }
    # В профиле Windows папка уже закрыта.
    if (-not $Elevated -and "$Path\".StartsWith("$env:USERPROFILE\", [StringComparison]::OrdinalIgnoreCase)) { exit 0 }
    & icacls.exe $Path /inheritance:r /grant:r "*${Sid}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
    if ($LASTEXITCODE) { Remove-Item -LiteralPath $Path -Force; throw 'icacls' }
    exit 0
}
catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
