# Ненайденная команда роняет набор (tests\helpers\StrictCommands.ps1) — на настоящих дочерних наборах: и с
# exit 0 в конце, и когда ошибку проглотил catch; а проверка «есть ли команда», объявленное заранее и
# собственный код выхода набора остаются как есть.
. (Join-Path $PSScriptRoot 'helpers\StrictCommands.ps1')
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')

$failed = 0
$passed = 0
function Assert-True([string]$Name, [bool]$Condition, [string]$Details = '') {
    if ($Condition) { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}{1}" -f $Name, $(if ($Details) { ": $Details" } else { '' })) -ForegroundColor Red }
}

$root = New-TestTempDir 'ac-strict'
try {
    $helper = Join-Path $PSScriptRoot 'helpers\StrictCommands.ps1'
    function Invoke-Suite([string]$Body) {
        $file = Join-Path $root ('suite-' + [guid]::NewGuid().ToString('N') + '.ps1')
        [IO.File]::WriteAllText($file, ". '$helper'`r`n$Body", (New-Object Text.UTF8Encoding $true))
        $out = $null | & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $file 2>$null | Out-String
        return [pscustomobject]@{ Code = $LASTEXITCODE; Out = $out }
    }
    $cases = @(
        @('ненайденная команда, а в конце exit 0', "Get-NoSuchThing`r`nexit 0", 1),
        @('ошибку проглотил catch', 'try { Get-NoSuchThing } catch { }', 1),
        @('вызов из функции, вывод скрыт', "function Use-It { Get-NoSuchThing -ErrorAction SilentlyContinue }`r`nUse-It 2>`$null", 1),
        @('негатив-контроль: всё нашлось', "Get-Date | Out-Null`r`nexit 0", 0),
        @('спросить, есть ли команда, — не вызов', "`$null = Get-Command Get-NoSuchThing -ErrorAction SilentlyContinue`r`nexit 0", 0),
        @('объявленная заранее', "`$global:expectedMissingCommands = @('Get-NoSuchThing')`r`ntry { Get-NoSuchThing } catch { }`r`nexit 0", 0),
        @('слово без дефиса — одно имя, а не два', "`$global:expectedMissingCommands = @('nosuchthing')`r`ntry { nosuchthing } catch { }`r`nexit 0", 0),
        @('свой код выхода не меняется', 'exit 3', 3))
    foreach ($case in $cases) {
        $run = Invoke-Suite $case[1]
        Assert-True ('{0} — код {1}' -f $case[0], $case[2]) ($run.Code -eq $case[2]) ("код {0}: {1}" -f $run.Code, $run.Out)
        if ($case[2] -eq 1) { Assert-True '  и команда названа' ($run.Out.Contains('Get-NoSuchThing')) $run.Out }
    }
}
finally { if (-not (Remove-TestTempDir $root)) { $script:failed++ } }

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed) -ForegroundColor $(if ($failed) { 'Red' } else { 'Green' })
if ($failed) { exit 1 }
