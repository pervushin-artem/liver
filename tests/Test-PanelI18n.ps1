# Переводы PowerShell-стороны панели (panel\i18n.ps1, docs/ПЕРЕВОДЫ.md) — исполнением.
#
# Держит четыре вещи:
#   1. помощник перевода: подстановки, формы числа ru/en, запасной английский, ключ
#      без перевода виден как есть, язык панели из settings.json (нет — английский);
#   2. подписи состояний и действий консоли — на языке панели, счётчик «2/3» не теряется;
#   3. каждый ключ, который panel\*.ps1 спрашивает у Get-PanelText, есть в словарях
#      обоих языков, а ru/en panel.json — с одинаковыми ключами;
#   4. насквозь: уведомление супервизора попадает в runtime\status.json по-английски,
#      когда в settings.json — "en", а журнал supervisor.log остаётся русским.
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
$repoRoot = Split-Path $PSScriptRoot -Parent
$panelDir = Join-Path $repoRoot 'panel'
. (Join-Path $panelDir 'agent-config.ps1')
. (Join-Path $panelDir 'agent-status.ps1')

$failed = 0
$passed = 0

function Assert-Equal([string]$Name, $Actual, $Expected) {
    if ($Actual -ceq $Expected) { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}: ждали '{1}', получили '{2}'" -f $Name, $Expected, $Actual) -ForegroundColor Red }
}
function Assert-True([string]$Name, [bool]$Condition, [string]$Details = '') {
    if ($Condition) { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}{1}" -f $Name, $(if ($Details) { ": $Details" } else { '' })) -ForegroundColor Red }
}

$utf8 = New-Object Text.UTF8Encoding $false
$temp = Join-Path ([IO.Path]::GetTempPath()) ("panel-i18n-" + [guid]::NewGuid().ToString('N'))
$savedHome = $env:AGENT_CONSOLE_HOME
$env:AGENT_CONSOLE_HOME = Join-Path $temp 'home'
New-Item -ItemType Directory -Force -Path $env:AGENT_CONSOLE_HOME | Out-Null
$settingsFile = Join-Path $env:AGENT_CONSOLE_HOME 'settings.json'
$script:stampShift = 0
function Set-TestLanguage([string]$Json) {
    if ($null -eq $Json) { if (Test-Path -LiteralPath $settingsFile) { Remove-Item -LiteralPath $settingsFile -Force }; return }
    [IO.File]::WriteAllText($settingsFile, $Json, $utf8)
    # Отметка времени записи — признак смены файла; две записи подряд могут её не сдвинуть.
    $script:stampShift++
    [IO.File]::SetLastWriteTimeUtc($settingsFile, [datetime]::UtcNow.AddSeconds(-10 * $script:stampShift))
}

try {
    Write-Host 'Помощник перевода:' -ForegroundColor Cyan
    Assert-Equal 'подстановка' (Get-PanelText 'ps.notice.sleep.waking' @{ bot = 'mail' } -Lang en) 'mail: a message arrived, starting it.'
    Assert-Equal 'подстановка по-русски' (Get-PanelText 'ps.notice.sleep.waking' @{ bot = 'mail' } -Lang ru) 'mail: пришло сообщение — поднимаю.'
    Assert-Equal 'несколько подстановок' (Get-PanelText 'ps.notice.wake.sent' @{ bot = 'b'; attempt = 2; max = 3 } -Lang en) 'b: API failure, waking it up (2/3).'
    Assert-Equal 'неизвестная подстановка остаётся видна' (Get-PanelText 'ps.notice.wake.sent' @{ bot = 'b' } -Lang en) 'b: API failure, waking it up ({attempt}/{max}).'
    Assert-Equal 'без параметров — текст как есть' (Get-PanelText 'ps.chat.claude_only' -Lang en) 'Chats exist only for agents in "session per chat" mode.'
    Assert-Equal 'ключа нет нигде — виден сам ключ' (Get-PanelText 'ps.no.such.key' -Lang en) 'ps.no.such.key'
    Assert-Equal 'языка нет — английский про запас' (Get-PanelText 'ps.error' @{ message = 'x' } -Lang 'de') 'Error: x'

    Write-Host 'Формы числа:' -ForegroundColor Cyan
    foreach ($case in @(@(1, 'one'), @(2, 'few'), @(4, 'few'), @(5, 'many'), @(11, 'many'), @(12, 'many'), @(14, 'many'), @(21, 'one'), @(22, 'few'), @(111, 'many'), @(0, 'many'), @(1.5, 'other'))) {
        Assert-Equal ("ru {0} -> {1}" -f $case[0], $case[1]) (Get-PanelPluralForm 'ru' $case[0]) $case[1]
    }
    foreach ($case in @(@(1, 'one'), @(0, 'other'), @(2, 'other'), @(21, 'other'))) {
        Assert-Equal ("en {0} -> {1}" -f $case[0], $case[1]) (Get-PanelPluralForm 'en' $case[0]) $case[1]
    }
    Assert-Equal 'неизвестный язык -> other' (Get-PanelPluralForm 'xx' 1) 'other'
    Assert-True 'ru: форма выбрана по count' ((Get-PanelText 'ps.startup.sleep_on' @{ count = 21 } -Lang ru) -like 'Сон включён: 21 агент оставлен спящим*')
    Assert-True 'ru: few' ((Get-PanelText 'ps.startup.sleep_on' @{ count = 3 } -Lang ru) -like '*3 агента оставлены*')
    Assert-True 'ru: many' ((Get-PanelText 'ps.startup.sleep_on' @{ count = 150 } -Lang ru) -like '*150 агентов оставлены*')
    Assert-True 'en: one' ((Get-PanelText 'ps.startup.sleep_on' @{ count = 1 } -Lang en) -like 'Sleep is on: 1 agent was left asleep.*')
    Assert-True 'en: other' ((Get-PanelText 'ps.startup.sleep_on' @{ count = 5 } -Lang en) -like 'Sleep is on: 5 agents were left asleep.*')

    Write-Host 'Язык панели:' -ForegroundColor Cyan
    Set-PanelLanguageOverride $null
    Set-TestLanguage $null
    Assert-Equal 'settings.json нет — английский' (Get-PanelLanguage) 'en'
    Set-TestLanguage '{"language":"ru"}'
    Assert-Equal 'settings.json: ru' (Get-PanelLanguage) 'ru'
    Assert-Equal 'фраза — на языке панели' (Get-PanelText 'ps.timers.result.failed') 'сбой'
    Set-TestLanguage '{"language":"en","other":1}'
    Assert-Equal 'смена языка видна без перезапуска' (Get-PanelLanguage) 'en'
    Set-TestLanguage '{"language":"zz"}'
    Assert-Equal 'неизвестный язык — английский' (Get-PanelLanguage) 'en'
    Set-TestLanguage '{не json'
    Assert-Equal 'испорченный settings.json — английский' (Get-PanelLanguage) 'en'
    Set-PanelLanguageOverride 'ru'
    Assert-Equal 'закреплённый язык важнее settings.json' (Get-PanelLanguage) 'ru'
    Set-PanelLanguageOverride $null

    Write-Host 'Подписи состояний и действий:' -ForegroundColor Cyan
    Assert-Equal 'состояние по-английски' (Get-PanelStateLabel 'idle' 'простаивает') 'idle'
    Set-PanelLanguageOverride 'en'
    Assert-Equal 'счётчик сбоя API переносится в перевод' (Get-PanelStateLabel 'api-stall' 'СБОЙ API 2/3') 'API FAILURE 2/3'
    Assert-Equal 'дубль со счётчиком' (Get-PanelStateLabel 'duplicate' 'ДУБЛЬ x2') 'DUPLICATE x2'
    Assert-Equal 'действие по-английски' (Get-RowActionText $true $true) '[Stop]'
    Assert-Equal 'выключенный — подпись состояния' (Get-RowActionText $false $false) '[disabled]'
    Assert-Equal 'секретарь по-английски' (Get-RowProviderLabel ([pscustomobject]@{ Kind = 'secretary'; Провайдер = 'Секретарь' })) 'Secretary'
    Assert-Equal 'модель этой машины — словом панели, не «Local»' (Get-RowProviderLabel ([pscustomobject]@{ Kind = 'local'; Провайдер = 'Local' })) 'This PC'
    Assert-Equal 'DeepSeek и Codex — именем' ((@('deepseek', 'codex') | ForEach-Object { Get-RowProviderLabel ([pscustomobject]@{ Kind = $_; Провайдер = (Get-EngineInfo $_).label }) }) -join ',') 'DeepSeek,Codex'
    Set-PanelLanguageOverride 'ru'
    Assert-Equal 'русский — подпись из каталога как есть' (Get-PanelStateLabel 'api-stall' 'СБОЙ API 2/3') 'СБОЙ API 2/3'
    Assert-Equal 'русское действие — из panel-actions.json' (Get-RowActionText $false $true) '[Запустить]'
    Assert-Equal 'модель этой машины по-русски' (Get-RowProviderLabel ([pscustomobject]@{ Kind = 'local'; Провайдер = 'Local' })) 'Этот ПК'
    Assert-Equal 'заголовок вкладки — то же слово' (Get-EngineDisplayLabel (Get-EngineInfo 'local')) 'Этот ПК'
    Assert-Equal 'строка таблицы: статус по коду' (Get-RowStatusLabel ([pscustomobject]@{ StateCode = 'sleeping'; Статус = 'спит' })) 'спит'
    Set-PanelLanguageOverride $null

    Write-Host 'Ошибки в строке уведомлений:' -ForegroundColor Cyan
    Assert-Equal 'приставка ошибки по-английски' (Get-PanelText 'ps.error' @{ message = 'boom' } -Lang en) 'Error: boom'
    Assert-True 'ошибка узнаётся на любом языке' ((Test-PanelErrorText 'Error: boom') -and (Test-PanelErrorText 'Ошибка: бум') -and -not (Test-PanelErrorText 'всё хорошо'))
    Assert-Equal 'приставка снимается' (Remove-PanelErrorPrefix 'Error: boom') 'boom'
    Assert-Equal 'русская приставка снимается' (Remove-PanelErrorPrefix 'Ошибка: бум') 'бум'

    Write-Host 'Словари и код:' -ForegroundColor Cyan
    $ruPanel = [IO.File]::ReadAllText((Join-Path $repoRoot 'locales\ru\panel.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
    $enPanel = [IO.File]::ReadAllText((Join-Path $repoRoot 'locales\en\panel.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
    $ruKeys = @($ruPanel.PSObject.Properties | ForEach-Object Name | Sort-Object)
    $enKeys = @($enPanel.PSObject.Properties | ForEach-Object Name | Sort-Object)
    Assert-Equal 'ru и en panel.json — одни и те же ключи' (($ruKeys -join ',')) (($enKeys -join ','))
    Assert-Equal '_comment — первым' (@($enPanel.PSObject.Properties)[0].Name + '|' + @($ruPanel.PSObject.Properties)[0].Name) '_comment|_comment'
    $enText = [IO.File]::ReadAllText((Join-Path $repoRoot 'locales\en\panel.json'), [Text.Encoding]::UTF8)
    Assert-True 'в английском panel.json нет кириллицы' ($enText -notmatch '[А-Яа-яЁё]')
    Assert-True 'в английском panel.json нет длинного тире' (-not $enText.Contains([string][char]0x2014))

    $used = @{}
    # Ключи спрашивают служба и консоль (panel\*.ps1) и установщик Windows (install\*.ps1).
    foreach ($file in @(Get-ChildItem -LiteralPath $panelDir -Filter '*.ps1') + @(Get-ChildItem -LiteralPath (Join-Path $repoRoot 'install') -Filter '*.ps1')) {
        $text = [IO.File]::ReadAllText($file.FullName, [Text.Encoding]::UTF8)
        foreach ($m in [regex]::Matches($text, "Get-PanelText\s+(?:-Key\s+)?'([^']+)'")) { $used[$m.Groups[1].Value] = $file.Name }
        foreach ($m in [regex]::Matches($text, "Key\s*=\s*'(ps\.[^']+)'")) { $used[$m.Groups[1].Value] = $file.Name }
        # Журнал супервизора: Write-SupervisorProblem <тема> '<ключ>' — ключ вторым.
        foreach ($m in [regex]::Matches($text, "Write-SupervisorProblem\s+\S+\s+'([^']+)'")) { $used[$m.Groups[1].Value] = $file.Name }
    }
    # Лаунчеры агентов и ярлык панели: ключ передаётся и в Stop-WithMessage / Exit-AlreadyRunning.
    $launcherFiles = @(Get-ChildItem -LiteralPath (Join-Path $repoRoot 'agents') -Filter '*.ps1' -Recurse) + @(Get-Item -LiteralPath (Join-Path $repoRoot 'install\start-panel.ps1'))
    foreach ($file in $launcherFiles) {
        $text = [IO.File]::ReadAllText($file.FullName, [Text.Encoding]::UTF8)
        foreach ($m in [regex]::Matches($text, "'(ps\.[a-z0-9_.]+)'")) { $used[$m.Groups[1].Value] = $file.Name }
    }
    # Служба Linux и macOS (console-core, Node) пишет в тот же журнал теми же ключами panel.json.
    foreach ($file in @(Get-ChildItem -LiteralPath (Join-Path $repoRoot 'console-core') -Filter '*.mjs' -Recurse)) {
        $text = [IO.File]::ReadAllText($file.FullName, [Text.Encoding]::UTF8)
        foreach ($m in [regex]::Matches($text, '["''`](ps\.[a-z0-9_.]+)["''`]')) { $used[$m.Groups[1].Value] = $file.Name }
    }
    Assert-True 'код спрашивает ключи (сканер не пуст)' ($used.Count -gt 100) ("найдено {0}" -f $used.Count)
    $ru = Get-PanelMessages 'ru'
    $en = Get-PanelMessages 'en'
    $missing = @($used.Keys | Where-Object { -not $ru.ContainsKey($_) -or -not $en.ContainsKey($_) } | ForEach-Object { '{0} ({1})' -f $_, $used[$_] })
    Assert-True 'каждый ключ из panel\*.ps1 и install\*.ps1 есть в ru и en' ($missing.Count -eq 0) ($missing -join ', ')
    $unused = @($enKeys | Where-Object { $_ -ne '_comment' -and -not $used.ContainsKey($_) -and $_ -notlike 'ps.startup.tag.*' -and $_ -notlike 'ps.timers.state.*' })
    Assert-True 'в panel.json нет ключей, которых не спрашивает код' ($unused.Count -eq 0) ($unused -join ', ')

    Write-Host 'Насквозь: уведомление супервизора в status.json:' -ForegroundColor Cyan
    # Настоящие функции супервизора разбором AST (launch-all.ps1 целиком поднимает агентов).
    $ast = Get-SupervisorAst (Split-Path $PSScriptRoot -Parent)
    foreach ($name in @('Invoke-SecretaryWatch', 'Write-SupervisorLog', 'Publish-PanelStatus', 'Test-RowAlive')) {
        $fn = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
        if (-not $fn) { throw "в коде супервизора не найдена функция $name — тест устарел вместе с панелью" }
        . ([scriptblock]::Create($fn.Extent.Text))
    }
    . (Join-Path $panelDir 'secretary-watch.ps1')
    $runtime = Get-PanelRuntimeDir
    New-Item -ItemType Directory -Force -Path $runtime | Out-Null
    $secDir = Join-Path $temp 'sec-main'
    New-Item -ItemType Directory -Force -Path $secDir | Out-Null
    function Start-AgentFromRow($Row) { }
    function Get-SecretaryProcess([string]$AgentDir) { return $null }
    function Get-AgentLockState([string]$Dir) { return [pscustomobject]@{ Held = $false; Stuck = $false } }
    $script:secretaryWatch = @{}
    $secretaryReviveMax = 3
    $script:statusPath = Join-Path $runtime 'status.json'
    $script:stateTracker = New-AgentStateTracker
    $script:supervisorStartedAt = Get-Date
    $script:headless = $true
    $script:sleepEnabled = $false
    $script:publishedNotice = ''
    $row = [pscustomobject]@{ Kind = 'secretary'; Key = 'secretary:sec-main'; Dir = $secDir; Бот = 'sec-main'; Провайдер = 'Секретарь'; Роль = ''; Модель = ''
        Статус = 'упал'; StateCode = 'crashed'; ProcessId = 0; OperatorStopped = $false; Disabled = $false; ПамятьМб = 0; ВнеВкладки = $false }
    $t0 = Get-Date '2026-11-01T03:23:16'
    function Get-Date { param([Parameter(ValueFromRemainingArguments = $true)]$Rest) if ($script:fakeNow -and -not $Rest) { return $script:fakeNow }; Microsoft.PowerShell.Utility\Get-Date @Rest }

    Set-TestLanguage '{"language":"en"}'
    $script:fakeNow = $t0
    Invoke-SecretaryWatch @($row) | Out-Null
    $script:fakeNow = $t0.AddMinutes(1)
    $notice = Invoke-SecretaryWatch @($row)
    Publish-PanelStatus @($row) $notice
    $script:fakeNow = $null
    $status = [IO.File]::ReadAllText($script:statusPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
    Assert-Equal 'notice в status.json — по-английски' ([string]$status.notice) 'Secretary sec-main went down, restarting it (attempt 1/3).'
    Assert-Equal 'подпись состояния в status.json остаётся русской (веб переводит по коду)' ([string]$status.agents[0].label) 'упал'
    $log = [IO.File]::ReadAllText((Join-Path $runtime 'supervisor.log'), [Text.Encoding]::UTF8)
    Assert-True 'журнал supervisor.log — по-русски' ($log -like '*Секретарь sec-main упал — поднимаю (попытка 1/3).*') $log

    Set-TestLanguage '{"language":"ru"}'
    $script:secretaryWatch = @{}
    $script:fakeNow = $t0.AddMinutes(10)
    Invoke-SecretaryWatch @($row) | Out-Null
    $script:fakeNow = $t0.AddMinutes(11)
    $notice = Invoke-SecretaryWatch @($row)
    $script:fakeNow = $null
    Assert-Equal 'тот же супервизор после смены языка — по-русски' $notice 'Секретарь sec-main упал — поднимаю (попытка 1/3).'
}
finally {
    $env:AGENT_CONSOLE_HOME = $savedHome
    if (-not (Remove-TestTempDir $temp)) { $script:failed++ }
}

Write-Host ''
if ($failed -gt 0) {
    Write-Host ("ПРОВАЛЕНО: {0}, пройдено: {1}" -f $failed, $passed) -ForegroundColor Red
    exit 1
}
Write-Host ("Все проверки пройдены: {0}" -f $passed) -ForegroundColor Green
exit 0
