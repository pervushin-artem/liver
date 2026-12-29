# Код супервизора Windows для наборов PowerShell: panel\launch-all.ps1 и модули
# panel\supervisor-*.ps1, которые он подключает точкой. Целиком launch-all.ps1 подключить
# нельзя — при загрузке он поднимает пульт, — поэтому функции берутся разбором AST, а копия
# рядом разъехалась бы с оригиналом. Здесь — одно дерево разбора на весь супервизор:
#
#   . (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')
#   $ast = Get-SupervisorAst $repoRoot                       # ошибка разбора — исключение
#   $ast = Get-SupervisorAst $repoRoot ([ref]$parseErrors)   # ошибки — в $parseErrors

# Файлы супервизора: launch-all.ps1 и подключаемые им supervisor-*.ps1, в его порядке. Модуль,
# который лежит в panel, но не подключён, — ошибка: тест проверял бы не то, что работает.
function Get-SupervisorFiles([string]$RepoRoot) {
    $panel = Join-Path $RepoRoot 'panel'
    $launchAll = Join-Path $panel 'launch-all.ps1'
    $text = [IO.File]::ReadAllText($launchAll, [Text.Encoding]::UTF8)
    $names = @([regex]::Matches($text, '(?m)^\. \(Join-Path \$PSScriptRoot ''(supervisor-[\w-]+\.ps1)''\)') | ForEach-Object { $_.Groups[1].Value })
    $present = @(Get-ChildItem -LiteralPath $panel -Filter 'supervisor-*.ps1' | ForEach-Object { $_.Name })
    $missing = @($present | Where-Object { $names -notcontains $_ })
    if ($names.Count -eq 0 -or $missing.Count) { throw ('launch-all.ps1 не подключает модули супервизора: ' + ($(if ($missing.Count) { $missing -join ', ' } else { 'ни одного' }))) }
    return @($launchAll) + @($names | ForEach-Object { Join-Path $panel $_ })
}

# Весь код супервизора одним текстом; граница файла — строка «# --- panel\<имя>».
function Get-SupervisorText([string]$RepoRoot) {
    $parts = foreach ($file in (Get-SupervisorFiles $RepoRoot)) {
        '# --- panel\' + (Split-Path $file -Leaf)
        [IO.File]::ReadAllText($file, [Text.Encoding]::UTF8)
    }
    return ($parts -join "`r`n")
}

function Get-SupervisorAst([string]$RepoRoot, $ParseErrors = $null) {
    $errors = @()
    foreach ($file in (Get-SupervisorFiles $RepoRoot)) {
        $fileErrors = $null
        [void][System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$null, [ref]$fileErrors)
        $errors += @($fileErrors | Where-Object { $_ } | ForEach-Object { '{0}:{1}: {2}' -f (Split-Path $file -Leaf), $_.Extent.StartLineNumber, $_.Message })
    }
    $combinedErrors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseInput((Get-SupervisorText $RepoRoot), [ref]$null, [ref]$combinedErrors)
    if (-not $errors.Count) { $errors += @($combinedErrors | Where-Object { $_ } | ForEach-Object { $_.Message }) }
    if ($ParseErrors -is [ref]) { $ParseErrors.Value = @($errors) }
    elseif ($errors.Count) { throw ('код супервизора не разбирается: ' + ($errors -join '; ')) }
    return $ast
}
