# Код супервизора Windows для наборов PowerShell: panel\launch-all.ps1 и модули
# panel\supervisor-*.ps1, которые он подключает точкой. Целиком launch-all.ps1 подключить
# нельзя — при загрузке он поднимает пульт, — поэтому функции берутся разбором AST, а копия
# рядом разъехалась бы с оригиналом.
#
#   . (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')
#
# подключает в набор все функции супервизора и модули panel, которые он подключает: по одной их не
# вырезают — забытая оставила бы проверку зелёной на ненайденной команде. Подмены набор объявляет ниже
# этой строки; вернуть настоящую на место подмены — . (Get-RealFunction 'Имя', …). Состояние супервизора
# ($script:… и настройки launch-all.ps1) набор заводит сам. Журнал супервизора — в $script:supervisorLogLines,
# а не в файл: каталог консоли в этот миг может быть настоящим.
#
# Для проверок по тексту и дереву разбора:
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

# Остальные модули panel, которые подключает launch-all.ps1, — полными путями, в его порядке.
function Get-SupervisorModules([string]$RepoRoot) {
    $text = [IO.File]::ReadAllText((Join-Path $RepoRoot 'panel\launch-all.ps1'), [Text.Encoding]::UTF8)
    return @([regex]::Matches($text, '(?m)^\. \(Join-Path \$PSScriptRoot ''([\w-]+\.ps1)''\)') | ForEach-Object { $_.Groups[1].Value } |
        Where-Object { $_ -notlike 'supervisor-*' } | ForEach-Object { Join-Path $RepoRoot "panel\$_" })
}

# Настоящие функции супервизора и его модулей текстом: без имён — все функции супервизора. Подключать точкой.
function Get-RealFunction([string[]]$Names = @()) {
    $isFunction = { param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }
    $found = @($script:supervisorTree.FindAll($isFunction, $false))
    if ($Names.Count) {
        foreach ($file in (Get-SupervisorModules $script:supervisorRoot)) {
            $found += @([System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$null, [ref]$null).FindAll($isFunction, $false))
        }
        $missing = @($Names | Where-Object { @($found.Name) -notcontains $_ })
        if ($missing.Count) { throw ('в коде супервизора нет функций: {0} — тест устарел вместе с панелью' -f ($missing -join ', ')) }
        $found = @($found | Where-Object { $Names -contains $_.Name })
    }
    return [scriptblock]::Create((@($found | ForEach-Object { $_.Extent.Text }) -join "`r`n"))
}

$script:supervisorRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$script:supervisorTree = Get-SupervisorAst $script:supervisorRoot
foreach ($supervisorModule in (Get-SupervisorModules $script:supervisorRoot)) { . $supervisorModule }
. (Get-RealFunction)
$script:supervisorLogLines = New-Object System.Collections.Generic.List[string]
function Write-SupervisorLog([string]$Text) { $script:supervisorLogLines.Add($Text) }
