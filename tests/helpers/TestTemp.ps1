# Временные папки наборов PowerShell: каждый набор убирает свои за собой, и неубранная
# папка — провал набора, а не молчание.
#
#   . (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
#   $root = New-TestTempDir 'ac-config'
#   try { ... } finally { if (-not (Remove-TestTempDir $root)) { $failed++ } }

function New-TestTempDir([string]$Prefix) {
    $path = Join-Path ([IO.Path]::GetTempPath()) ($Prefix + '-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $path | Out-Null
    return $path
}

function Test-TestPathInside([string]$Path, [string]$Root) {
    $full = [IO.Path]::GetFullPath($Path).TrimEnd('\')
    $base = [IO.Path]::GetFullPath($Root).TrimEnd('\')
    return ($full -ieq $base) -or $full.StartsWith($base + '\', [StringComparison]::OrdinalIgnoreCase)
}

# Убирает папку целиком. Вернёт $false и напечатает причину, если не вышло.
function Remove-TestTempDir([string]$Path) {
    if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return $true }
    # Только своё: папки внутри %TEMP%, не сам %TEMP% и не что-то ещё.
    $tempRoot = [IO.Path]::GetTempPath()
    if (-not (Test-TestPathInside $Path $tempRoot) -or (Test-TestPathInside $tempRoot $Path)) {
        Write-Host ("  ПРОВАЛ не временная папка набора, не удаляю: {0}" -f $Path) -ForegroundColor Red
        return $false
    }
    $parent = Split-Path ([IO.Path]::GetFullPath($Path).TrimEnd('\')) -Parent
    # PowerShell не удаляет папку, внутри которой стоит его текущее место («because it is
    # in use»), и не удаляет из неё ничего. Лаунчер, вызванный в процессе набора (-DryRun),
    # переходит в рабочую папку агента — а она внутри временной.
    $here = Get-Location
    if ($here.Provider.Name -eq 'FileSystem' -and (Test-TestPathInside $here.ProviderPath $Path)) { Set-Location -LiteralPath $parent }
    if (Test-TestPathInside ([Environment]::CurrentDirectory) $Path) { [Environment]::CurrentDirectory = $parent }
    $lastError = $null
    # Только что остановленный дочерний процесс отпускает свои файлы не сразу.
    for ($attempt = 0; $attempt -lt 10; $attempt++) {
        try {
            Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop
            return $true
        }
        catch {
            $lastError = $_.Exception.Message
            if (-not (Test-Path -LiteralPath $Path)) { return $true }
            Start-Sleep -Milliseconds 300
        }
    }
    Write-Host ("  ПРОВАЛ временная папка не убрана: {0}: {1}" -f $Path, $lastError) -ForegroundColor Red
    return $false
}
