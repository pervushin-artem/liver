# Изоляция консоли агента (инцидент 03.10.2026).
#
# Что защищаем. Панель запускает агента дочерним процессом. При UseShellExecute=
# $false консольный потомок НАСЛЕДУЕТ консоль родителя: интерфейс агента рисуется
# поверх пульта, а строки пульта лезут в диалог агента. Оператор увидел ровно это,
# решил, что панель сломалась, и открыл вторую — получив вдобавок конфликт служб.
#
# Почему тест выглядит именно так. Проверять ЧТЕНИЕМ тут нечего: обе ветки кода
# выглядят одинаково правильно, разницу даёт только исполнение. Поэтому тест
# ЗАПУСКАЕТ процесс обоими способами и сравнивает дескриптор консоли (GetConsole-
# Window) родителя и потомка. Старый способ обязан дать ТОТ ЖЕ дескриптор — это
# встроенный негатив-контроль: если он вдруг совпадать перестанет, тест потерял
# различающую силу и об этом скажет, а не промолчит зелёным.
#
# Функции берутся РАЗБОРОМ кода супервизора, а не копией рядом: копия разъехалась бы
# с оригиналом при первой же правке, и тест продолжил бы проверять мёртвый код.

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
. (Join-Path (Split-Path $PSScriptRoot -Parent) 'panel\agent-env.ps1')
$failures = New-Object Collections.Generic.List[string]

function Assert-True([bool]$Condition, [string]$Message) {
    if ($Condition) { Write-Host ("  OK   {0}" -f $Message) -ForegroundColor Green }
    else { Write-Host ("  ПАДЕНИЕ {0}" -f $Message) -ForegroundColor Red; $script:failures.Add($Message) }
}

# --- берём определения функций из самого скрипта панели ----------------------
$parseErrors = $null
$ast = Get-SupervisorAst (Split-Path $PSScriptRoot -Parent) ([ref]$parseErrors)
if ($parseErrors -and $parseErrors.Count) { throw "код супервизора не разбирается: $($parseErrors.Count) ошибок" }

$functions = @{}
foreach ($fn in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)) {
    $functions[$fn.Name] = $fn
}

foreach ($name in @('Start-ScrubbedProcess', 'ConvertTo-CommandLineArgument', 'ConvertTo-CmdEscapedLine', 'Get-ConsoleStartArguments', 'Start-ScrubbedConsoleProcess')) {
    Assert-True $functions.ContainsKey($name) "супервизор объявляет $name"
    if ($functions.ContainsKey($name)) { . ([scriptblock]::Create($functions[$name].Extent.Text)) }
}

# Запасной путь обязан звать именно оконный запуск. Утверждение выводится из
# текста функции, а не повторяет его: вернут Start-ScrubbedProcess — тест покраснеет.
if ($functions.ContainsKey('Start-AgentTabs')) {
    $tabsText = $functions['Start-AgentTabs'].Extent.Text + "`n" + $functions['Start-AgentWindow'].Extent.Text
    Assert-True ($tabsText -match 'Start-ScrubbedConsoleProcess') 'запасной путь Start-AgentTabs поднимает агента в своём окне'
    $fallbackLine = @($tabsText -split "`n" | Where-Object { $_ -match "Start-Scrubbed\w*Process\s+'powershell\.exe'" })
    Assert-True (@($fallbackLine | Where-Object { $_ -notmatch 'Start-ScrubbedConsoleProcess' }).Count -eq 0) `
        'в запасном пути не осталось запуска powershell в консоль панели'
    Assert-True ($tabsText -match '\$exited\s*=\s*\$process\.WaitForExit') 'результат WaitForExit читается, а не отбрасывается'
}
else { Assert-True $false 'супервизор объявляет Start-AgentTabs' }

# --- измерение: чья консоль досталась потомку --------------------------------
Add-Type -Namespace FsTest -Name Con -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern System.IntPtr GetConsoleWindow();
'@

$probe = Join-Path $env:TEMP ('fs-console-probe-{0}.ps1' -f ([guid]::NewGuid().ToString('N')))
$report = Join-Path $env:TEMP ('fs-console-report-{0}.txt' -f ([guid]::NewGuid().ToString('N')))
@"
Add-Type -Namespace FsTest -Name Con -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern System.IntPtr GetConsoleWindow();
'@
`$handle = [FsTest.Con]::GetConsoleWindow()
`$marker = [Environment]::GetEnvironmentVariable('CLAUDE_CONSOLE_PROBE_MARKER')
Add-Content -LiteralPath '$report' -Value ("{0}|{1}" -f `$handle, `$(if (`$marker) { `$marker } else { '<нет>' })) -Encoding UTF8
"@ | Set-Content -LiteralPath $probe -Encoding UTF8

$env:CLAUDE_CONSOLE_PROBE_MARKER = 'НЕ ДОЛЖЕН ДОЕХАТЬ'
$parentHandle = [FsTest.Con]::GetConsoleWindow()
$args = "-NoProfile -ExecutionPolicy Bypass -File `"$probe`""

function Wait-ForLines([string]$Path, [int]$Count, [int]$TimeoutSeconds = 30) {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if (Test-Path -LiteralPath $Path) {
            $lines = @(Get-Content -LiteralPath $Path -ErrorAction SilentlyContinue)
            if ($lines.Count -ge $Count) { return $lines }
        }
        Start-Sleep -Milliseconds 200
    }
    return @(Get-Content -LiteralPath $Path -ErrorAction SilentlyContinue)
}

try {
    # Негатив-контроль: прежний способ. Он ОБЯЗАН отдать ту же консоль — иначе
    # измерение ничего не различает и зелёный результат ничего не значит.
    Start-ScrubbedProcess 'powershell.exe' $args | Out-Null
    $lines = Wait-ForLines $report 1
    Assert-True ($lines.Count -ge 1) 'прежний способ: потомок отчитался'
    if ($lines.Count -ge 1) {
        $inheritedHandle = ($lines[0] -split '\|')[0]
        Assert-True ($inheritedHandle -eq [string]$parentHandle) `
            'негатив-контроль: прежний способ отдаёт потомку КОНСОЛЬ ПАНЕЛИ (измерение различает)'
    }

    # Проверяемый способ: своё окно. Оно настоящее и видно на экране, поэтому открывается
    # только на машине GitHub (или по LIVER_TEST_WINDOWS=1): на компьютере владельца тест
    # окон не открывает (tests/test-no-windows.mjs).
    if ($env:GITHUB_ACTIONS -eq 'true' -or $env:LIVER_TEST_WINDOWS -eq '1') {
        Start-ScrubbedConsoleProcess 'powershell.exe' $args 'Проба изоляции' | Out-Null
        $lines = Wait-ForLines $report 2
        Assert-True ($lines.Count -ge 2) 'новый способ: потомок отчитался'
        if ($lines.Count -ge 2) {
            $parts = $lines[1] -split '\|'
            Assert-True ($parts[0] -ne [string]$parentHandle) 'агент получает СВОЮ консоль, а не консоль панели'
            Assert-True ($parts[0] -ne '0') 'у агента есть настоящее консольное окно'
            Assert-True ($parts[1] -eq '<нет>') 'очистка окружения CLAUDE* пережила запуск через новое окно'
        }
    }
    else { Write-Host '  ПРОПУСК своё окно агента: открылось бы на экране — проверяется на GitHub (GITHUB_ACTIONS) или с LIVER_TEST_WINDOWS=1' -ForegroundColor DarkGray }
}
finally {
    $env:CLAUDE_CONSOLE_PROBE_MARKER = $null
    Remove-Item -LiteralPath $probe -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $report -ErrorAction SilentlyContinue
}

Write-Host ''
if ($failures.Count) { Write-Host ("ПАДЕНИЙ: {0}" -f $failures.Count) -ForegroundColor Red; exit 1 }
Write-Host 'Все проверки пройдены.' -ForegroundColor Green
