# Проверка сна и пробуждения агентов исполнением, а не чтением.
. (Join-Path $PSScriptRoot 'helpers\StrictCommands.ps1')
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
# Тексты проверяются по-русски: язык панели закреплён, а не взят из settings.json машины.
Set-PanelLanguageOverride 'ru'

$failed = 0
$passed = 0

function Assert-True([string]$Name, [bool]$Actual, [bool]$Expected = $true) {
    if ($Actual -eq $Expected) {
        $script:passed++
        Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green
    }
    else {
        $script:failed++
        Write-Host ("  ПРОВАЛ {0}: ждали {1}, получили {2}" -f $Name, $Expected, $Actual) -ForegroundColor Red
    }
}

function Assert-Equal([string]$Name, $Actual, $Expected) {
    if ("$Actual" -eq "$Expected") {
        $script:passed++
        Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green
    }
    else {
        $script:failed++
        Write-Host ("  ПРОВАЛ {0}: ждали '{1}', получили '{2}'" -f $Name, $Expected, $Actual) -ForegroundColor Red
    }
}

Write-Host 'Адрес пробы:' -ForegroundColor Cyan

# РАВЕНСТВОМ, а не «не содержит getUpdates». Подмена метода на getUpdates не
# упала бы: она тихо съела бы сообщение оператора (подтвердив очередь) и отобрала
# канал у работающего агента. Проверка «нет запрещённого» пропустила бы любой
# третий метод, который так же ломает канал.
Assert-Equal 'адрес пробы задан равенством' `
    (Get-PendingProbeUrl '123:ABC') 'https://api.telegram.org/bot123:ABC/getWebhookInfo'
Assert-Equal 'без токена адреса нет' (Get-PendingProbeUrl '') ''

Write-Host 'Сокрытие токена:' -ForegroundColor Cyan

# Текст ошибки HTTP содержит полный адрес запроса вместе с токеном, и он попадает
# в строку сообщений панели.
$leak = 'Ошибка запроса https://api.telegram.org/bot7654321:AAHf-9xQz_ABC-def/getWebhookInfo'
Assert-True 'токен не остаётся в тексте ошибки' (-not (Hide-BotToken $leak).Contains('AAHf-9xQz_ABC-def'))
Assert-True 'остальной текст ошибки сохранён' ((Hide-BotToken $leak).Contains('Ошибка запроса'))

Write-Host 'Кого можно усыплять:' -ForegroundColor Cyan

$idle = [pscustomobject]@{ StateCode = 'idle'; Статус = 'простаивает' }

# Единственный необратимый исход подсистемы: усыпить агента, которого нечем
# разбудить. Панель следит за ботом; нет бота — нет пробуждения, и агент остался
# бы выключен навсегда, причём молча.
Assert-True 'без токена не усыпляем НИКОГДА' (Test-CanSleep $idle '') $false
Assert-True 'простаивающий с токеном усыпляется' (Test-CanSleep $idle '123:ABC') $true

# Набор статусов выводится ИЗ ИСТОЧНИКА, а не переписывается сюда руками:
# ручной список разошёлся бы с кодом при первом же новом статусе, и новый статус
# молча получил бы право на сон. Источник — каталог состояний, по которому
# супервизор подписывает строки (console-core/agent-states.json).
$catalogPath = Join-Path (Split-Path $PSScriptRoot -Parent) 'console-core\agent-states.json'
$catalog = [IO.File]::ReadAllText($catalogPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
$codes = @($catalog.states | ForEach-Object { [string]$_.code })
Assert-True 'коды состояний вычитаны из каталога, а не переписаны сюда' ($codes.Count -ge 10)

# Подпись у всех одна и та же — «простаивает»: решает код, а не текст.
$sleepable = @($codes | Where-Object { Test-CanSleep ([pscustomobject]@{ StateCode = $_; Статус = 'простаивает' }) '123:ABC' })
Assert-Equal 'спать разрешено ровно одному коду состояния' ($sleepable -join ',') 'idle'
# Подпись переводится и правится в каталоге: сравнение с русским словом молча выключило
# бы сон, доставку расписания и ввод таймеров.
Assert-True 'код idle с другой подписью — спать можно' (Test-CanSleep ([pscustomobject]@{ StateCode = 'idle'; Статус = 'idle (renamed)' }) '123:ABC') $true
# Код по подписи — для строк ниже: New-Row принимает подпись, как её видит человек.
$script:codeByLabel = @{}
foreach ($state in @($catalog.states)) { $script:codeByLabel[[string]$state.label] = [string]$state.code }

Write-Host 'Засыпание по простою:' -ForegroundColor Cyan

$now = Get-Date
$noTimers = [pscustomobject]@{ Known = $true; Count = 0; Durable = 0; Volatile = 0 }
Assert-True 'простой меньше порога — не спим' `
    (Test-ShouldAutoSleep $idle '123:ABC' $now.AddMinutes(-10) $now 30 $noTimers) $false
Assert-True 'простой достиг порога — спим' `
    (Test-ShouldAutoSleep $idle '123:ABC' $now.AddMinutes(-30) $now 30 $noTimers) $true
Assert-True 'порог 0 выключает засыпание' `
    (Test-ShouldAutoSleep $idle '123:ABC' $now.AddMinutes(-99) $now 0 $noTimers) $false
Assert-True 'без отметки начала простоя не спим' `
    (Test-ShouldAutoSleep $idle '123:ABC' $null $now 30 $noTimers) $false
Assert-True 'работающего не усыпляем даже после долгого простоя' `
    (Test-ShouldAutoSleep ([pscustomobject]@{ StateCode = 'working'; Статус = 'работает' }) '123:ABC' $now.AddHours(-5) $now 30 $noTimers) $false

Write-Host 'Пробуждение:' -ForegroundColor Cyan

Assert-True 'сообщений нет — не будим' (Test-ShouldWake 0 $null $now 90) $false
Assert-True 'сообщение есть — будим' (Test-ShouldWake 1 $null $now 90) $true

# Без задержки следующая же проба подняла бы ВТОРОЙ экземпляр: очередь остаётся
# непустой, пока проснувшийся агент не загрузится и не заберёт её сам. Два
# потребителя одного токена — это 409 и статус ДУБЛЬ.
Assert-True 'сразу после запуска второй раз не будим' `
    (Test-ShouldWake 1 $now.AddSeconds(-10) $now 90) $false
Assert-True 'после выдержки будим снова' `
    (Test-ShouldWake 1 $now.AddSeconds(-120) $now 90) $true

Write-Host 'Разбор ответа Telegram:' -ForegroundColor Cyan

Assert-True 'обычный ответ разобран' `
    ((Read-PendingUpdateCount '{"ok":true,"result":{"pending_update_count":3}}').Count -eq 3)
Assert-True 'очередь пуста — это успех, а не сбой' `
    ((Read-PendingUpdateCount '{"ok":true,"result":{"pending_update_count":0}}').Ok) $true

# Сбой, отданный как «сообщений нет», навсегда оставил бы агента спящим, и на
# экране это выглядело бы штатной работой. Успех и отказ обязаны различаться.
Assert-True 'пустой ответ — это СБОЙ, а не «нет сообщений»' ((Read-PendingUpdateCount '').Ok) $false
Assert-True 'мусор в ответе — это СБОЙ' ((Read-PendingUpdateCount 'не json').Ok) $false
Assert-True 'отказ Telegram — это СБОЙ' `
    ((Read-PendingUpdateCount '{"ok":false,"description":"Unauthorized"}').Ok) $false
Assert-True 'причина отказа сохранена' `
    ((Read-PendingUpdateCount '{"ok":false,"description":"Unauthorized"}').Error.Contains('Unauthorized'))

# Отказ Telegram цитирует запрос целиком — вместе с токеном.
$withToken = '{"ok":false,"description":"bad request bot7654321:AAHf-9xQz_ABC-def"}'
Assert-True 'токен не протекает из причины отказа' `
    (-not (Read-PendingUpdateCount $withToken).Error.Contains('AAHf-9xQz_ABC-def'))

Write-Host 'Чтение токена:' -ForegroundColor Cyan

$tempAgent = Join-Path ([IO.Path]::GetTempPath()) ("agent-sleep-test-{0}" -f [guid]::NewGuid())
New-Item -ItemType Directory -Force -Path $tempAgent | Out-Null
try {
    Assert-Equal 'у каталога без токена — пустая строка' (Read-AgentBotToken $tempAgent) ''

    Set-Content -LiteralPath (Join-Path $tempAgent '.env') -Encoding Ascii -Value @(
        '# комментарий', 'TELEGRAM_BOT_TOKEN=123456:XYZ-token', 'TELEGRAM_ALLOWED_USER_ID=1')
    Assert-Equal 'токен Claude прочитан из .env' (Read-AgentBotToken $tempAgent) '123456:XYZ-token'
    Set-Content -LiteralPath (Join-Path $tempAgent '.env') -Encoding Ascii -Value @(' TELEGRAM_BOT_TOKEN=1:a', 'TELEGRAM_BOT_TOKEN = 1:a', 'TELEGRAM_BOT_TOKEN= 1:a', 'TELEGRAM_BOT_TOKEN=')
    Assert-Equal 'пробелы вокруг «=» и перед именем плагин не понимает — токена нет и для панели' (Read-AgentBotToken $tempAgent) ''

    $codexAgent = Join-Path ([IO.Path]::GetTempPath()) ("agent-sleep-codex-{0}" -f [guid]::NewGuid())
    New-Item -ItemType Directory -Force -Path $codexAgent | Out-Null
    try {
        # Ровно тем же способом, которым его пишет codex-bridge/setup-token.ps1.
        (ConvertTo-SecureString '999:CODEX-token' -AsPlainText -Force) | ConvertFrom-SecureString |
            Set-Content -LiteralPath (Join-Path $codexAgent 'token.dpapi') -Encoding Ascii
        Assert-Equal 'токен Codex расшифрован' (Read-AgentBotToken $codexAgent) '999:CODEX-token'
        # Запуск из PowerShell 7 через промежуточный процесс (node, cmd): в PSModulePath —
        # модуль Security от 7, который 5.1 не загружает. Так было на раннере GitHub Actions.
        # Имя каталога — как у PowerShell 7 (...\PowerShell\Modules): по нему его и узнают.
        $fakeModules = Join-Path $codexAgent 'PowerShell\Modules'
        $fakeSecurity = Join-Path $fakeModules 'Microsoft.PowerShell.Security'
        New-Item -ItemType Directory -Force -Path $fakeSecurity | Out-Null
        Set-Content -LiteralPath (Join-Path $fakeSecurity 'Microsoft.PowerShell.Security.psd1') -Encoding Ascii -Value @(
            '@{', "ModuleVersion = '7.0.0.0'", "CompatiblePSEditions = @('Core')", "PowerShellVersion = '7.0'",
            "CmdletsToExport = @('ConvertTo-SecureString', 'ConvertFrom-SecureString', 'Get-Acl', 'Set-Acl')", '}')
        $savedModulePath = $env:PSModulePath
        try {
            $env:PSModulePath = "$fakeModules;$savedModulePath"
            $probe = $null | & powershell.exe -NoProfile -NonInteractive -Command "`$ErrorActionPreference = 'Stop'; ConvertTo-SecureString 'x' -AsPlainText -Force | Out-Null; 'loaded'" 2>$null
            Assert-True 'с PSModulePath от PowerShell 7 модуль Security в 5.1 не грузится (иначе проверка ниже ничего не доказывает)' ($probe -ne 'loaded')
            $sleepScript = (Join-Path (Split-Path $PSScriptRoot -Parent) 'panel\agent-sleep.ps1').Replace("'", "''")
            $read = $null | & powershell.exe -NoProfile -NonInteractive -Command ". '$sleepScript'; Read-AgentBotToken '$($codexAgent.Replace("'", "''"))'"
            Assert-Equal 'токен Codex расшифрован и под PSModulePath от PowerShell 7' "$read".Trim() '999:CODEX-token'
        }
        finally { $env:PSModulePath = $savedModulePath }
        Assert-Equal 'каталоги PowerShell 7 убираются, каталоги 5.1 остаются' (Get-DesktopModulePath 'C:\Users\user\Documents\PowerShell\Modules;C:\Program Files\PowerShell\Modules;c:\program files\powershell\7\Modules;C:\Program Files\WindowsPowerShell\Modules;C:\WINDOWS\system32\WindowsPowerShell\v1.0\Modules\') 'C:\Program Files\WindowsPowerShell\Modules;C:\WINDOWS\system32\WindowsPowerShell\v1.0\Modules\'
    }
    finally { if (-not (Remove-TestTempDir $codexAgent)) { $script:failed++ } }
}
finally { if (-not (Remove-TestTempDir $tempAgent)) { $script:failed++ } }

Write-Host 'Автомат сна:' -ForegroundColor Cyan

# Побочные действия подменяются заглушками: видно, что именно автомат сделал, а
# не только что он «отработал без ошибок».
function New-FakeActions([hashtable]$Log, [scriptblock]$Answer) {
    return @{
        # GetNewClosure обязателен: без него блок ищет $Log и $Answer не там, где
        # они заданы, а там, где вызван. Совпадение имён со скриптом делает часть
        # проверок зелёными вхолостую, и это тем опаснее, что выглядит рабочим.
        IsAlive    = { param($row) [bool]$row.Alive }
        GetToken   = { param($dir) [string]$Log.Tokens[$dir] }.GetNewClosure()
        StopAgent  = { param($row) $Log.Stopped += [string]$row.Dir }.GetNewClosure()
        StartAgent = { param($row) $Log.Started += [string]$row.Dir }.GetNewClosure()
        StartProbe = { param($token) $Log.Probed += [string]$token; return @{ Token = $token } }.GetNewClosure()
        PollProbe  = { param($handle) return (& $Answer $handle) }.GetNewClosure()
        GetTimers  = { param($row) [pscustomobject]@{ Known = $true; Count = 0; Durable = 0; Volatile = 0 } }
    }
}

function New-Log([hashtable]$Tokens) {
    return @{ Tokens = $Tokens; Stopped = @(); Started = @(); Probed = @() }
}

function New-Row([string]$Dir, [string]$Status, [bool]$Alive) {
    return [pscustomobject]@{ Dir = $Dir; Статус = $Status; StateCode = $script:codeByLabel[$Status]; Бот = $Dir; Alive = $Alive }
}

$config = @{ IdleMinutes = 30; ProbeSeconds = 10; Cooldown = 90; MaxProbes = 8; TimersTtlMinutes = 5 }
$pending = { param($h) @{ Done = $true; Ok = $true; Count = 1; Error = '' } }
$empty = { param($h) @{ Done = $true; Ok = $true; Count = 0; Error = '' } }
$broken = { param($h) @{ Done = $true; Ok = $false; Count = 0; Error = 'сеть недоступна' } }
$hanging = { param($h) @{ Done = $false } }
$tokens = @{ 'A' = '111:AAA'; 'B' = '222:BBB' }

# Самое опасное, что может сделать автомат: спросить Telegram за ЖИВОГО агента.
# Второй потребитель одного токена рвёт опрос первому, то есть проба сломала бы
# работающего агента — ровно того, кого трогать нельзя.
$log = New-Log $tokens
$state = New-SleepState
[void](Update-SleepState $state @((New-Row 'A' 'работает' $true), (New-Row 'B' 'простаивает' $true)) (Get-Date) $config (New-FakeActions $log $empty))
Assert-Equal 'живых агентов не опрашиваем вовсе' ($log.Probed.Count) 0

# 429 от Telegram: каждый запрос раньше срока продлевает запрет. Проба раз в 10 с
# держала новый бот в запрете бесконечно (24.11.2026) — после 429 спрашиваем через минуту.
$flood = { param($h) @{ Done = $true; Ok = $false; Count = 0; Error = 'Response status code does not indicate success: 429 (Too Many Requests).' } }
$log = New-Log $tokens
$state = New-SleepState
$t0 = Get-Date
$actions = New-FakeActions $log $flood
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0 $config $actions)
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds(1) $config $actions)
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds(20) $config $actions)
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds(45) $config $actions)
Assert-Equal '429: до минуты не переспрашиваем' ($log.Probed.Count) 1
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds(62) $config $actions)
Assert-Equal '429: через минуту спрашиваем снова' ($log.Probed.Count) 2
$log = New-Log $tokens
$state = New-SleepState
$actions = New-FakeActions $log $broken
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0 $config $actions)
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds(1) $config $actions)
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds(12) $config $actions)
Assert-Equal 'прочие отказы — прежний шаг 10 с' ($log.Probed.Count) 2

# Простой считается от первого тика, а не от запуска панели.
$log = New-Log $tokens
$state = New-SleepState
$t0 = Get-Date
$actions = New-FakeActions $log $empty
[void](Update-SleepState $state @((New-Row 'A' 'простаивает' $true)) $t0 $config $actions)
[void](Update-SleepState $state @((New-Row 'A' 'простаивает' $true)) $t0.AddMinutes(29) $config $actions)
Assert-Equal 'до порога не усыпляем' ($log.Stopped.Count) 0
[void](Update-SleepState $state @((New-Row 'A' 'простаивает' $true)) $t0.AddMinutes(31) $config $actions)
Assert-Equal 'за порогом усыпили' (($log.Stopped) -join ',') 'A'

# Устаревший агент (поднят до смены кода) засыпает после короткого простоя: на
# следующее сообщение он поднимется уже с новым кодом. Без отметки — прежний порог.
$log = New-Log $tokens
$state = New-SleepState
$actions = New-FakeActions $log $empty
$outdatedConfig = $config.Clone(); $outdatedConfig.OutdatedIdleMinutes = 5
$old = New-Row 'A' 'простаивает' $true; $old | Add-Member -NotePropertyName Outdated -NotePropertyValue $true
$fresh = New-Row 'B' 'простаивает' $true; $fresh | Add-Member -NotePropertyName Outdated -NotePropertyValue $false
[void](Update-SleepState $state @($old, $fresh) $t0 $outdatedConfig $actions)
[void](Update-SleepState $state @($old, $fresh) $t0.AddMinutes(4) $outdatedConfig $actions)
Assert-Equal 'устаревший до 5 минут простоя не спит' ($log.Stopped.Count) 0
[void](Update-SleepState $state @($old, $fresh) $t0.AddMinutes(6) $outdatedConfig $actions)
Assert-Equal 'устаревший засыпает после 5 минут, свежий — нет' (($log.Stopped) -join ',') 'A'

# Фоновая работа (рендер, расшифровка): по транскрипту агент «простаивает», но
# ждёт уведомления о конце команды. Усыпить его — убить и команду, и уведомление
# (06–09.11.2026 монтаж серии простоял ночь). Кончилась работа — снова можно спать.
$log = New-Log $tokens
$state = New-SleepState
$actions = New-FakeActions $log $empty
$busy = @{ On = $true }
$actions.HasBackgroundWork = { param($row) [bool]$busy.On }.GetNewClosure()
[void](Update-SleepState $state @((New-Row 'A' 'простаивает' $true)) $t0 $config $actions)
[void](Update-SleepState $state @((New-Row 'A' 'простаивает' $true)) $t0.AddMinutes(45) $config $actions)
Assert-Equal 'идёт фоновая работа — не усыпляем' ($log.Stopped.Count) 0
$busy.On = $false
[void](Update-SleepState $state @((New-Row 'A' 'простаивает' $true)) $t0.AddMinutes(60) $config $actions)
Assert-Equal 'отсчёт простоя — заново от конца работы' ($log.Stopped.Count) 0
[void](Update-SleepState $state @((New-Row 'A' 'простаивает' $true)) $t0.AddMinutes(76) $config $actions)
Assert-Equal 'работа кончилась и прошёл порог — усыпили' (($log.Stopped) -join ',') 'A'

# Поиск фоновой работы по дереву процессов: оболочки и ffmpeg — работа, каналы — нет.
$table = @{
    10 = [pscustomobject]@{ ProcessId = 10; ParentProcessId = 1;  Name = 'powershell.exe' }
    11 = [pscustomobject]@{ ProcessId = 11; ParentProcessId = 10; Name = 'claude.exe' }
    12 = [pscustomobject]@{ ProcessId = 12; ParentProcessId = 11; Name = 'bun.exe' }
    13 = [pscustomobject]@{ ProcessId = 13; ParentProcessId = 11; Name = 'node.exe' }
}
Assert-Equal 'одни каналы и MCP — работы нет' (@(Get-BackgroundWorkProcesses 10 $table).Count) 0
$table[14] = [pscustomobject]@{ ProcessId = 14; ParentProcessId = 11; Name = 'bash.exe' }
$table[15] = [pscustomobject]@{ ProcessId = 15; ParentProcessId = 14; Name = 'ffmpeg.exe' }
$table[16] = [pscustomobject]@{ ProcessId = 16; ParentProcessId = 1;  Name = 'ffmpeg.exe' }
Assert-Equal 'фоновая команда и её ffmpeg найдены, чужой ffmpeg — нет' ((@(Get-BackgroundWorkProcesses 10 $table) | ForEach-Object { $_.ProcessId } | Sort-Object) -join ',') '14,15'
# Слушатель таймеров (хук asyncRewake через bash) — служба всей сессии, не работа:
# иначе агент Claude не засыпает никогда.
$listenerTable = @{
    10 = [pscustomobject]@{ ProcessId = 10; ParentProcessId = 1;  Name = 'powershell.exe'; CommandLine = 'powershell.exe -File launch.ps1' }
    11 = [pscustomobject]@{ ProcessId = 11; ParentProcessId = 10; Name = 'claude.exe'; CommandLine = 'claude.exe' }
    17 = [pscustomobject]@{ ProcessId = 17; ParentProcessId = 11; Name = 'bash.exe'; CommandLine = '"C:\Program Files\Git\bin\bash.exe" -c "node \"C:/repo/console-core/timer-listener.mjs\" --agent a"' }
    18 = [pscustomobject]@{ ProcessId = 18; ParentProcessId = 17; Name = 'bash.exe'; CommandLine = 'bash.exe -c "node \"C:/repo/console-core/timer-listener.mjs\" --agent a"' }
    19 = [pscustomobject]@{ ProcessId = 19; ParentProcessId = 18; Name = 'node.exe'; CommandLine = 'node C:/repo/console-core/timer-listener.mjs --agent a' }
}
Assert-Equal 'слушатель таймеров — не фоновая работа' (@(Get-BackgroundWorkProcesses 10 $listenerTable).Count) 0

# Сервер управления компьютером держит помощника PowerShell всю сессию после первого
# действия с экраном — служба, не работа: иначе агент, раз тронувший экран, не засыпал.
# Настоящая работа рядом с ним (оболочка агента) по-прежнему видна.
$computerTable = @{
    10 = [pscustomobject]@{ ProcessId = 10; ParentProcessId = 1;  Name = 'powershell.exe'; CommandLine = 'powershell.exe -File launch.ps1' }
    11 = [pscustomobject]@{ ProcessId = 11; ParentProcessId = 10; Name = 'claude.exe'; CommandLine = 'claude.exe' }
    20 = [pscustomobject]@{ ProcessId = 20; ParentProcessId = 11; Name = 'node.exe'; CommandLine = '"C:\Program Files\nodejs\node.exe" C:\repo\claude-router\computer-mcp.mjs' }
    21 = [pscustomobject]@{ ProcessId = 21; ParentProcessId = 20; Name = 'powershell.exe'; CommandLine = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File C:\repo\claude-router\computer-win.ps1' }
}
Assert-Equal 'помощник управления компьютером — не фоновая работа' (@(Get-BackgroundWorkProcesses 10 $computerTable).Count) 0
$computerTable[22] = [pscustomobject]@{ ProcessId = 22; ParentProcessId = 11; Name = 'bash.exe'; CommandLine = 'bash.exe -c "sleep 600"' }
Assert-Equal 'рядом с ним команда агента — работа' ((@(Get-BackgroundWorkProcesses 10 $computerTable) | ForEach-Object { $_.ProcessId }) -join ',') '22'

# Агент вернулся к работе — отсчёт простоя обязан начаться заново, иначе он
# уснёт посреди работы, едва снова затихнув на секунду.
$log = New-Log $tokens
$state = New-SleepState
$actions = New-FakeActions $log $empty
[void](Update-SleepState $state @((New-Row 'A' 'простаивает' $true)) $t0 $config $actions)
[void](Update-SleepState $state @((New-Row 'A' 'работает' $true)) $t0.AddMinutes(20) $config $actions)
[void](Update-SleepState $state @((New-Row 'A' 'простаивает' $true)) $t0.AddMinutes(40) $config $actions)
Assert-Equal 'после работы отсчёт простоя начинается заново' ($log.Stopped.Count) 0

# Агент без токена: усыпить его — единственный необратимый исход подсистемы.
$log = New-Log @{ 'A' = '' }
$state = New-SleepState
$actions = New-FakeActions $log $empty
[void](Update-SleepState $state @((New-Row 'A' 'простаивает' $true)) $t0 $config $actions)
[void](Update-SleepState $state @((New-Row 'A' 'простаивает' $true)) $t0.AddHours(5) $config $actions)
Assert-Equal 'без токена не усыпляем' ($log.Stopped.Count) 0
[void](Update-SleepState $state @((New-Row 'A' 'закрыт' $false)) $t0.AddHours(5) $config $actions)
Assert-Equal 'без токена и не опрашиваем' ($log.Probed.Count) 0

# Пробуждение.
$log = New-Log $tokens
$state = New-SleepState
$actions = New-FakeActions $log $pending
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0 $config $actions)
Assert-Equal 'спящего спросили' ($log.Probed.Count) 1
Assert-Equal 'по одной пробе агента за раз' ($log.Started.Count) 0
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds(1) $config $actions)
Assert-Equal 'пришло сообщение — подняли' (($log.Started) -join ',') 'A'

# Дубль — самый вероятный дефект: очередь остаётся непустой, пока поднятый агент
# не загрузится и не заберёт её сам, поэтому следующая проба снова видит «есть
# сообщение». Без выдержки автомат поднял бы второй экземпляр, а два потребителя
# одного токена дают 409 и статус ДУБЛЬ.
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds(20) $config $actions)
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds(40) $config $actions)
Assert-Equal 'второй экземпляр не поднимаем' ($log.Started.Count) 1

# Замок занят (прежний лаунчер ещё убирает): попытка — на следующей пробе, а не через выдержку.
$log = New-Log $tokens
$state = New-SleepState
$actions = New-FakeActions $log $pending
$actions.StartAgent = { param($row) $log.Started += [string]$row.Dir; return ($log.Started.Count -gt 1) }.GetNewClosure()
$notices = @(0, 1, 12, 13, 24, 25 | ForEach-Object { Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds($_) $config $actions })
Assert-Equal 'замок занят — повтор со следующей пробой, поднятый — один раз' ($log.Started.Count) 2
Assert-Equal 'о пробуждении сказано один раз' (@($notices | Where-Object { $_ }).Count) 1

# Пустая очередь — не повод будить.
$log = New-Log $tokens
$state = New-SleepState
$actions = New-FakeActions $log $empty
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0 $config $actions)
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds(1) $config $actions)
Assert-Equal 'сообщений нет — не будим' ($log.Started.Count) 0

# Сбой связи не должен ни будить, ни залипать навсегда.
$log = New-Log $tokens
$state = New-SleepState
$actions = New-FakeActions $log $broken
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0 $config $actions)
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds(1) $config $actions)
Assert-Equal 'на сбое не будим' ($log.Started.Count) 0
# Один провал — ещё не сбой: после сна компьютера первые пробы проваливаются у
# всех спящих разом, а через 10 с всё в порядке (тревога мигала, 23.11.2026).
Assert-True 'единичный провал не зажигает «спит·сбой»' (-not $state.Failed['A'])
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds(12) $config $actions)
Assert-Equal 'после сбоя пробуем снова, а не сдаёмся' ($log.Probed.Count) 2
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds(13) $config $actions)
Assert-True 'второй провал подряд в пределах выдержки — ещё не сбой' (-not $state.Failed['A'])
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds(30) $config $actions)
$notice = Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds(31) $config $actions
Assert-True 'затянувшийся сбой отмечен и виден в статусе' ([bool]$state.Failed['A'])
Assert-True 'о сбое сказано один раз' ([string]$notice -like '*не удаётся спросить Telegram*')

# Сеть вернулась после короткого провала — отсчёт сбоя начинается заново.
$log = New-Log $tokens
$state = New-SleepState
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0 $config (New-FakeActions $log $broken))
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds(1) $config (New-FakeActions $log $broken))
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds(11) $config (New-FakeActions $log $empty))
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds(12) $config (New-FakeActions $log $empty))
Assert-True 'удачная проба снимает отсчёт провалов' (-not $state.FailingSince.ContainsKey('A'))
Assert-True 'и сбой не зажигается' (-not $state.Failed['A'])

# Незавершённая проба не должна порождать вторую по тому же агенту.
$log = New-Log $tokens
$state = New-SleepState
$actions = New-FakeActions $log $hanging
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0 $config $actions)
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $t0.AddSeconds(60) $config $actions)
Assert-Equal 'пока ответа нет, второй запрос не шлём' ($log.Probed.Count) 1

# Сотня спящих агентов не должна разом открыть сотню соединений.
$log = New-Log @{}
$many = @()
for ($i = 1; $i -le 20; $i++) {
    $log.Tokens["A$i"] = "$i`:TOKEN"
    $many += New-Row "A$i" 'спит' $false
}
$state = New-SleepState
[void](Update-SleepState $state $many $t0 $config (New-FakeActions $log $hanging))
Assert-Equal 'запросов в воздухе не больше предела' ($log.Probed.Count) 8

Write-Host 'Настоящий запрос (локальный сервер вместо Telegram):' -ForegroundColor Cyan

# Здесь проверяется НЕ логика решений (она выше), а сам транспорт: реальный
# HttpClient, реальный разбор ответа, реальный автомат. Заглушка стоит только на
# месте самого Telegram, потому что свободного бота у оператора нет, а трогать
# рабочих нельзя — второй потребитель токена рвёт опрос агенту.
function Invoke-FakeTelegram([string]$Body, [int]$Status = 200, [string]$Reason = 'OK') {
    $listener = New-Object Net.Sockets.TcpListener ([Net.IPAddress]::Loopback), 0
    $listener.Start()
    try {
        $port = ([Net.IPEndPoint]$listener.Server.LocalEndPoint).Port
        $accept = $listener.AcceptTcpClientAsync()

        $client = New-Object Net.Http.HttpClient
        $client.Timeout = [TimeSpan]::FromSeconds(10)
        $task = $client.GetStringAsync("http://127.0.0.1:$port/bot123:ABC/getWebhookInfo")

        if (-not $accept.Wait(5000)) { throw 'локальный сервер не дождался запроса' }
        $tcp = $accept.Result
        $stream = $tcp.GetStream()
        $buffer = New-Object byte[] 4096
        [void]$stream.Read($buffer, 0, $buffer.Length)   # прочитать запрос целиком

        $payload = [Text.Encoding]::UTF8.GetBytes($Body)
        $head = "HTTP/1.1 $Status $Reason`r`nContent-Type: application/json`r`nContent-Length: $($payload.Length)`r`nConnection: close`r`n`r`n"
        $headBytes = [Text.Encoding]::ASCII.GetBytes($head)
        $stream.Write($headBytes, 0, $headBytes.Length)
        $stream.Write($payload, 0, $payload.Length)
        $stream.Flush()
        $tcp.Close()

        [void][Threading.Tasks.Task]::WaitAny(@($task), 5000)
        return @{ Task = $task }
    }
    finally { $listener.Stop() }
}

$handle = Invoke-FakeTelegram '{"ok":true,"result":{"pending_update_count":2}}'
$answer = Read-TelegramProbe $handle
Assert-True 'ответ дошёл через настоящий HttpClient' ([bool]$answer.Done)
Assert-True 'ответ признан успешным' ([bool]$answer.Ok)
Assert-Equal 'очередь сообщений прочитана' ($answer.Count) 2

# Тот же путь, но агент поднимается по-настоящему решением автомата, а не
# отдельной веткой теста.
$log = New-Log @{ 'A' = '111:AAA' }
$state = New-SleepState
$live = @{
    IsAlive    = { param($row) [bool]$row.Alive }
    GetToken   = { param($dir) [string]$Log.Tokens[$dir] }.GetNewClosure()
    StopAgent  = { param($row) $Log.Stopped += [string]$row.Dir }.GetNewClosure()
    StartAgent = { param($row) $Log.Started += [string]$row.Dir }.GetNewClosure()
    StartProbe = { param($token) Invoke-FakeTelegram '{"ok":true,"result":{"pending_update_count":1}}' }
    PollProbe  = { param($handle) Read-TelegramProbe $handle }
}
$now = Get-Date
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $now $config $live)
[void](Update-SleepState $state @((New-Row 'A' 'спит' $false)) $now.AddSeconds(1) $config $live)
Assert-Equal 'сквозь настоящий запрос агент поднят' (($log.Started) -join ',') 'A'

# Отказ HTTP обязан отличаться от «сообщений нет»: иначе спящий агент, до бота
# которого не достучаться, не проснулся бы никогда и выглядел бы штатно спящим.
$badHandle = Invoke-FakeTelegram '{"ok":false,"description":"Unauthorized"}' 401 'Unauthorized'
$badAnswer = Read-TelegramProbe $badHandle
Assert-True 'ответ 401 признан сбоем, а не пустой очередью' (-not $badAnswer.Ok)
Assert-True 'токен не протёк в текст ошибки' (-not ([string]$badAnswer.Error).Contains('123:ABC'))

Write-Host 'Реакции и правки спящего не будят:' -ForegroundColor Cyan

# offset в адресе подтвердил бы очередь, то есть съел бы сообщение человека.
Assert-Equal 'адрес просмотра очереди задан равенством' `
    (Get-QueuePeekUrl '123:ABC') 'https://api.telegram.org/bot123:ABC/getUpdates?timeout=0&limit=100'
$like = '{"update_id":1,"message_reaction":{"message_id":5}}'
Assert-True 'только реакция и правка — тихо' (Test-OnlyQuietUpdates ('{"ok":true,"result":[' + $like + ',{"update_id":2,"edited_message":{"message_id":5}}]}'))
Assert-True 'среди них сообщение — будить' (-not (Test-OnlyQuietUpdates ('{"ok":true,"result":[' + $like + ',{"update_id":2,"message":{"message_id":6}}]}')))
Assert-True 'пусто — будить по счётчику' (-not (Test-OnlyQuietUpdates '{"ok":true,"result":[]}'))
Assert-True 'полная страница — будить' (-not (Test-OnlyQuietUpdates ('{"ok":true,"result":[' + ((@($like) * 100) -join ',') + ']}')))
Assert-True 'отказ и мусор — будить' (-not (Test-OnlyQuietUpdates '{"ok":false}') -and -not (Test-OnlyQuietUpdates 'x') -and -not (Test-OnlyQuietUpdates ''))

# Оба шага настоящим транспортом: счётчик, затем просмотр.
function Get-TwoStepAnswer([string]$Peek, [int]$Status = 200) {
    $handle = Invoke-FakeTelegram '{"ok":true,"result":{"pending_update_count":1}}'
    $second = (Invoke-FakeTelegram $Peek $Status).Task
    $handle.StartPeek = { $second }.GetNewClosure()
    $first = Read-TelegramProbe $handle
    Assert-True 'после счётчика ответа ещё нет' (-not $first.Done)
    return (Read-TelegramProbe $handle)
}
$answer = Get-TwoStepAnswer ('{"ok":true,"result":[' + $like + ']}')
Assert-True 'одна реакция: спим дальше, сбоя нет' ($answer.Done -and $answer.Ok -and $answer.Count -eq 0)
$answer = Get-TwoStepAnswer '{"ok":true,"result":[{"update_id":2,"message":{"message_id":6}}]}'
Assert-Equal 'сообщение: будим' $answer.Count 1
$answer = Get-TwoStepAnswer '{"ok":false}' 409
Assert-True 'просмотр не удался: будим по счётчику' ($answer.Ok -and $answer.Count -eq 1)

# Настоящий Start-TelegramProbe: просмотр идёт тем же клиентом и по своему адресу.
$fakeHttp = [pscustomobject]@{ Urls = (New-Object Collections.ArrayList) }
$fakeHttp | Add-Member ScriptMethod GetStringAsync { param($url) [void]$this.Urls.Add($url); return [Threading.Tasks.Task]::FromResult([string]$(if ($url -like '*getWebhookInfo') { '{"ok":true,"result":{"pending_update_count":1}}' } else { '{"ok":true,"result":[{"update_id":1,"message_reaction":{}}]}' })) }
$handle = Start-TelegramProbe $fakeHttp '123:ABC'
[void](Read-TelegramProbe $handle)
$answer = Read-TelegramProbe $handle
Assert-Equal 'два запроса: счётчик и просмотр' (($fakeHttp.Urls) -join ' ') ((Get-PendingProbeUrl '123:ABC') + ' ' + (Get-QueuePeekUrl '123:ABC'))

Write-Host 'Свои таймеры агентов:' -ForegroundColor Cyan

function New-TimerTranscript([string[]]$Lines) {
    $path = Join-Path ([IO.Path]::GetTempPath()) ("agent-timers-{0}.jsonl" -f [guid]::NewGuid())
    [IO.File]::WriteAllText($path, (($Lines -join "`n") + "`n"), (New-Object Text.UTF8Encoding $false))
    return $path
}

$realCron = '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"CronCreate","input":{"cron":"7 * * * *"}}]}}'
$realWake = '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"ScheduleWakeup","input":{}}]}}'
$realKill = '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"CronDelete","input":{"id":"x"}}]}}'
$otherTool = '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{}}]}}'

# Главная ловушка этой проверки. Поиск подстрокой «CronCreate» пометил бы агента
# как имеющего таймер в трёх безобидных случаях: он читал описание инструмента,
# он обсуждал таймеры словами, инструмент упомянут в чужом результате. Такой
# агент не уснул бы никогда, и сон тихо перестал бы работать на всём флоте.
$mentions = @(
    '{"type":"assistant","message":{"content":[{"type":"text","text":"Могу поставить CronCreate раз в час, если нужно."}]}}',
    '{"type":"user","message":{"content":[{"type":"tool_result","content":"CronCreate: Schedule a prompt to be enqueued at a future time."}]}}'
)

$p = New-TimerTranscript $mentions
try { Assert-Equal 'упоминание в тексте — не таймер' ((Get-ClaudeTimerCount $p).Count) 0 }
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

$p = New-TimerTranscript @($otherTool, $realCron, $otherTool)
try { Assert-Equal 'настоящий вызов CronCreate засчитан' ((Get-ClaudeTimerCount $p).Count) 1
$p2 = New-TimerTranscript @($otherTool, $realCron, $otherTool)
try { Assert-Equal 'и он именно ПЕРЕНОСИМЫЙ' ((Get-ClaudeTimerCount $p2).Durable) 1 }
finally { Remove-Item -LiteralPath $p2 -Force -ErrorAction SilentlyContinue } }
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

$p = New-TimerTranscript @($realWake)
try { Assert-Equal 'ScheduleWakeup — тоже таймер' ((Get-ClaudeTimerCount $p).Count) 1
# С 03.09.2026 отложенное пробуждение тоже ПЕРЕНОСИМО: панель вычисляет его срок
# из момента постановки и задержки и держит на диске. Непереносимых видов не
# осталось вовсе — значит и агентов, которым сон запрещён, больше нет.
$p2 = New-TimerTranscript @($realWake)
try {
    Assert-Equal 'и он тоже ПЕРЕНОСИМЫЙ' ((Get-ClaudeTimerCount $p2).Durable) 1
    Assert-Equal 'непереносимых у него нет' ((Get-ClaudeTimerCount $p2).Volatile) 0
    Assert-True 'значит агент с ним может спать' (Test-TimersAllowSleep (Get-ClaudeTimerCount $p2))
}
finally { Remove-Item -LiteralPath $p2 -Force -ErrorAction SilentlyContinue } }
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

$p = New-TimerTranscript @($realCron, $realKill)
try { Assert-Equal 'снятое задание не считается' ((Get-ClaudeTimerCount $p).Count) 0 }
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

$p = New-TimerTranscript @($otherTool, 'мусор, не json', $realCron)
try { Assert-Equal 'битая строка не срывает подсчёт' ((Get-ClaudeTimerCount $p).Count) 1 }
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

# Незнание — не «таймеров нет».
$absent = Get-ClaudeTimerCount (Join-Path ([IO.Path]::GetTempPath()) 'нет-такого-файла.jsonl')
Assert-True 'без транскрипта — состояние неизвестно' (-not $absent.Known)
Assert-True 'при незнании спать нельзя' (Test-TimersAllowSleep $absent) $false
Assert-True 'без таймеров спать можно' (Test-TimersAllowSleep ([pscustomobject]@{ Known = $true; Count = 0; Volatile = 0 })) $true
Assert-True 'с непереносимым заданием спать нельзя' (Test-TimersAllowSleep ([pscustomobject]@{ Known = $true; Count = 1; Volatile = 1 })) $false
# А крон-задание сну не мешает: панель забрала его себе и поднимет агента к
# сроку. Держать агента поднятым ради него значило бы платить памятью за
# работу, которая уже обеспечена, — то есть отменить всю затею со сном.
Assert-True 'переносимое крон-задание спать не мешает' (Test-TimersAllowSleep ([pscustomobject]@{ Known = $true; Count = 3; Durable = 3; Volatile = 0 })) $true

# Codex: расписание лежит на диске и переживает перезапуск, но усыплённый мост
# всё равно не отработает свой крон.
$codexDir = Join-Path ([IO.Path]::GetTempPath()) ("agent-timers-codex-{0}" -f [guid]::NewGuid())
New-Item -ItemType Directory -Force -Path (Join-Path $codexDir 'state') | Out-Null
try {
    $scheduleFile = Join-Path (Join-Path $codexDir 'state') 'schedule.json'
    Assert-Equal 'у Codex без файла расписаний — ноль' ((Get-CodexTimerCount $codexDir).Count) 0
    Assert-True 'и это ЗНАНИЕ, а не незнание' ((Get-CodexTimerCount $codexDir).Known)

    Set-Content -LiteralPath $scheduleFile -Encoding UTF8 -Value `
        '{"version":1,"crons":[{"jobId":"a","expression":"34 9 * * *"}],"wakeups":[],"locks":0}'
    Assert-Equal 'крон Codex найден' ((Get-CodexTimerCount $codexDir).Count) 1
    # Задание Codex ПЕРЕНОСИМО и сну не мешает: срок лежит на диске готовым,
    # панель поднимает мост к нему, а выполняет задание сам мост — он догоняет
    # пропущенное. Пометить это непереносимым значило бы навсегда оставить самого
    # тяжёлого агента поднятым ради работы, которая и так обеспечена.
    Assert-Equal 'задание Codex считается переносимым' ((Get-CodexTimerCount $codexDir).Durable) 1
    Assert-Equal 'и сну оно не мешает' ((Get-CodexTimerCount $codexDir).Volatile) 0
    Assert-True 'значит Codex спать может' (Test-TimersAllowSleep (Get-CodexTimerCount $codexDir))

    Set-Content -LiteralPath $scheduleFile -Encoding UTF8 -Value 'не json'
    Assert-True 'битое расписание — незнание, а не ноль' (-not (Get-CodexTimerCount $codexDir).Known)
}
finally { if (-not (Remove-TestTempDir $codexDir)) { $script:failed++ } }

# И сквозь автомат: агент с таймером не усыпляется, сколько бы ни простаивал.
$log = New-Log @{ 'A' = '111:AAA' }
$state = New-SleepState
$withTimer = New-FakeActions $log $empty
$withTimer.GetTimers = { param($row) [pscustomobject]@{ Known = $true; Count = 1; Durable = 0; Volatile = 1 } }
$t = Get-Date
[void](Update-SleepState $state @((New-Row 'A' 'простаивает' $true)) $t $config $withTimer)
[void](Update-SleepState $state @((New-Row 'A' 'простаивает' $true)) $t.AddHours(9) $config $withTimer)
Assert-Equal 'агента со своим расписанием не усыпляем' ($log.Stopped.Count) 0

# А без таймеров — усыпляем, иначе защита превратилась бы в отмену всей затеи.
$log = New-Log @{ 'A' = '111:AAA' }
$state = New-SleepState
$noTimer = New-FakeActions $log $empty
$t = Get-Date
[void](Update-SleepState $state @((New-Row 'A' 'простаивает' $true)) $t $config $noTimer)
[void](Update-SleepState $state @((New-Row 'A' 'простаивает' $true)) $t.AddMinutes(31) $config $noTimer)
Assert-Equal 'без расписания усыпляем как прежде' (($log.Stopped) -join ',') 'A'

# Отсечка по времени. Транскрипт продолжается через перезапуски агента, а задания
# нет — они умирают вместе с процессом. Без отсечки агент, однажды заведший
# таймер, не уснул бы уже никогда, даже спустя недели.
$oldCron = '{"type":"assistant","timestamp":"2026-09-01T10:00:00.000Z","message":{"content":[{"type":"tool_use","name":"CronCreate","input":{}}]}}'
$newCron = '{"type":"assistant","timestamp":"2026-09-03T10:00:00.000Z","message":{"content":[{"type":"tool_use","name":"CronCreate","input":{}}]}}'
$since = [DateTime]::Parse('2026-09-02T00:00:00Z').ToUniversalTime()

$p = New-TimerTranscript @($oldCron)
try { Assert-Equal 'задание до запуска процесса мертво и не считается' ((Get-ClaudeTimerCount $p $since).Count) 0 }
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

$p = New-TimerTranscript @($oldCron, $newCron)
try { Assert-Equal 'заведённое после запуска — считается' ((Get-ClaudeTimerCount $p $since).Count) 1 }
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

$p = New-TimerTranscript @($oldCron, $newCron)
try { Assert-Equal 'без отсечки считаются оба' ((Get-ClaudeTimerCount $p).Count) 2 }
finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }

# Кэш. Разбор транскрипта стоит до 1,2 с на файле в 244 МБ, а условие «пора
# спать» истинно на КАЖДОМ тике цикла: без кэша панель замерла бы намертво.
$log = New-Log @{ 'A' = '111:AAA' }
$state = New-SleepState
$counted = @{ Calls = 0 }
$counting = New-FakeActions $log $empty
$counting.GetTimers = { param($row) $counted.Calls++; [pscustomobject]@{ Known = $true; Count = 1; Durable = 0; Volatile = 1 } }.GetNewClosure()
$t = Get-Date
[void](Update-SleepState $state @((New-Row 'A' 'простаивает' $true)) $t $config $counting)
for ($i = 1; $i -le 20; $i++) {
    [void](Update-SleepState $state @((New-Row 'A' 'простаивает' $true)) $t.AddMinutes(31).AddSeconds($i) $config $counting)
}
Assert-Equal 'транскрипт разбирается один раз, а не на каждом тике' ($counted.Calls) 1

# Но и не навсегда: таймер могли снять, и агент обязан получить право уснуть.
[void](Update-SleepState $state @((New-Row 'A' 'простаивает' $true)) $t.AddMinutes(40) $config $counting)
Assert-Equal 'по истечении срока кэша спрашиваем заново' ($counted.Calls) 2

Write-Host 'Простой после перезапуска панели:' -ForegroundColor Cyan

# 29.12.2026: панель перезапустилась в 08:05, и агенты, которым не писали два часа и сутки,
# в 09:10 всё ещё «простаивали с ~08:05» — отсчёт простоя начинался заново с перезапуска.
# Теперь начало простоя — последний ход или сообщение, но не раньше запуска процесса агента.
function New-IdleRow([string]$Dir, $LastActivity, $ProcessStartedAt) {
    $row = New-Row $Dir 'простаивает' $true
    $row | Add-Member -NotePropertyName LastActivity -NotePropertyValue $LastActivity
    $row | Add-Member -NotePropertyName ProcessStartedAt -NotePropertyValue $ProcessStartedAt
    return $row
}
$t = Get-Date
$log = New-Log $tokens
$state = New-SleepState
$actions = New-FakeActions $log $empty
[void](Update-SleepState $state @((New-IdleRow 'A' $t.AddHours(-2) $t.AddDays(-2)), (New-IdleRow 'B' $t.AddHours(-2) $t.AddMinutes(-1))) $t $config $actions)
Assert-Equal 'молчащий два часа засыпает на первом же тике, а не через полчаса' (($log.Stopped) -join ',') 'A'
# Разбуженный сообщением: процесс новый, последний ход — давний. Без нижней границы по
# запуску процесса он уснул бы, не успев прочитать сообщение, ради которого его подняли.
[void](Update-SleepState $state @((New-IdleRow 'B' $t.AddHours(-2) $t.AddMinutes(-1))) $t.AddMinutes(28) $config $actions)
Assert-Equal 'только что поднятый простаивает с подъёма: до получаса не спит' (($log.Stopped) -join ',') 'A'
[void](Update-SleepState $state @((New-IdleRow 'B' $t.AddHours(-2) $t.AddMinutes(-1))) $t.AddMinutes(30) $config $actions)
Assert-Equal 'через полчаса после подъёма — спит' (($log.Stopped) -join ',') 'A,B'

# Мягкая остановка (роутер, Codex) идёт секунды, процесс ещё жив и «простаивает»: прошлое
# процесса уже взято в отсчёт, второй просьбы уснуть на следующем тике быть не должно.
$log = New-Log $tokens
$state = New-SleepState
$actions = New-FakeActions $log $empty
$draining = New-IdleRow 'A' $t.AddHours(-2) $t.AddDays(-2)
for ($i = 0; $i -lt 5; $i++) { [void](Update-SleepState $state @($draining) $t.AddSeconds($i * 2) $config $actions) }
Assert-Equal 'пока идёт мягкая остановка — одна просьба, а не на каждом тике' (($log.Stopped) -join ',') 'A'

# Не известно, когда был последний ход или когда запущен процесс, — прежний отсчёт от тика.
$log = New-Log $tokens
$state = New-SleepState
$actions = New-FakeActions $log $empty
[void](Update-SleepState $state @((New-IdleRow 'A' $null $t.AddDays(-2)), (New-IdleRow 'B' $t.AddHours(-2) $null)) $t $config $actions)
[void](Update-SleepState $state @((New-IdleRow 'A' $null $t.AddDays(-2)), (New-IdleRow 'B' $t.AddHours(-2) $null)) $t.AddMinutes(29) $config $actions)
Assert-Equal 'без фактов — не спим раньше получаса от первого взгляда' ($log.Stopped.Count) 0
[void](Update-SleepState $state @((New-IdleRow 'A' $null $t.AddDays(-2)), (New-IdleRow 'B' $t.AddHours(-2) $null)) $t.AddMinutes(31) $config $actions)
Assert-Equal 'и засыпаем через полчаса, как прежде' (($log.Stopped) -join ',') 'A,B'

# Фоновая работа перезапускает отсчёт с этого момента, а не с давнего хода.
$log = New-Log $tokens
$state = New-SleepState
$actions = New-FakeActions $log $empty
$work = @{ On = $true }
$actions.HasBackgroundWork = { param($row) [bool]$work.On }.GetNewClosure()
[void](Update-SleepState $state @((New-IdleRow 'A' $t.AddHours(-2) $t.AddDays(-2))) $t $config $actions)
Assert-Equal 'идёт фоновая работа — не спит, хоть ход и давний' ($log.Stopped.Count) 0
$work.On = $false
[void](Update-SleepState $state @((New-IdleRow 'A' $t.AddHours(-2) $t.AddDays(-2))) $t.AddMinutes(29) $config $actions)
Assert-Equal 'работа кончилась — полчаса с её конца' ($log.Stopped.Count) 0
[void](Update-SleepState $state @((New-IdleRow 'A' $t.AddHours(-2) $t.AddDays(-2))) $t.AddMinutes(31) $config $actions)
Assert-Equal 'а потом спит' (($log.Stopped) -join ',') 'A'

# Принятая, но не начатая работа (очередь чата, письмо таймера, срок расписания Codex): Telegram
# о ней усыплённому уже не скажет — не усыплять, как служба Linux и macOS (putToSleep).
$log = New-Log $tokens
$state = New-SleepState
$actions = New-FakeActions $log $empty
$pending = @{ On = $true }
$actions.HasPendingWork = { param($row) [bool]$pending.On }.GetNewClosure()
[void](Update-SleepState $state @((New-IdleRow 'A' $t.AddHours(-2) $t.AddDays(-2))) $t $config $actions)
Assert-Equal 'принятая работа ждёт — не спит, хоть ход и давний' ($log.Stopped.Count) 0
$pending.On = $false
[void](Update-SleepState $state @((New-IdleRow 'A' $t.AddHours(-2) $t.AddDays(-2))) $t.AddMinutes(29) $config $actions)
Assert-Equal 'работу взяли — отсчёт простоя заново' ($log.Stopped.Count) 0
[void](Update-SleepState $state @((New-IdleRow 'A' $t.AddHours(-2) $t.AddDays(-2))) $t.AddMinutes(31) $config $actions)
Assert-Equal 'а потом спит' (($log.Stopped) -join ',') 'A'
# Супервизор спрашивает ядро (pending-work.mjs), а не свою копию: разбор AST.
$wakeAst = Get-SupervisorAst (Split-Path $PSScriptRoot -Parent)
$pendingFn = $wakeAst.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'New-SupervisorSleepActions' }, $true)
$pendingPair = @(($pendingFn.Find({ param($n) $n -is [System.Management.Automation.Language.HashtableAst] }, $true)).KeyValuePairs | Where-Object { $_.Item1.Extent.Text -eq 'HasPendingWork' })
Assert-True 'действия сна супервизора спрашивают Test-AgentPendingWork' ($pendingPair.Count -eq 1 -and $pendingPair[0].Item2.Extent.Text -match 'Test-AgentPendingWork')
$pendingCheck = $wakeAst.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-AgentPendingWork' }, $true)
Assert-True 'Test-AgentPendingWork зовёт console-core\service\pending-work.mjs' ([bool]($pendingCheck -and $pendingCheck.Extent.Text -match 'pending-work\.mjs'))

# Без токена — никогда, сколько бы ни молчал.
$log = New-Log @{ 'B' = '222:BBB' }
$state = New-SleepState
$actions = New-FakeActions $log $empty
[void](Update-SleepState $state @((New-IdleRow 'A' $t.AddDays(-5) $t.AddDays(-6))) $t $config $actions)
[void](Update-SleepState $state @((New-IdleRow 'A' $t.AddDays(-5) $t.AddDays(-6))) $t.AddHours(1) $config $actions)
Assert-Equal 'без токена давний ход сна не даёт' ($log.Stopped.Count) 0

Write-Host 'Роутер чатов («сессия на чат»):' -ForegroundColor Cyan

# Роутер не засыпал никогда: таймеры спрашивались у транскрипта общей сессии, а её id в этом
# режиме лежит в session.shared.id — «транскрипт не прочитан», значит спать нельзя (29.12.2026).
Assert-True 'прежний путь роутера: транскрипта нет — спать нельзя' (Test-TimersAllowSleep (Get-ClaudeTimerCount $null)) $false
Assert-True 'роутеру своего расписания не завести — спать можно' (Test-TimersAllowSleep (Get-ChatRouterTimerCount)) $true
# Супервизор спрашивает роутер именно так (New-SupervisorSleepActions, GetTimers): разбор AST, а не копия.
$ast = Get-SupervisorAst (Split-Path $PSScriptRoot -Parent)
$sleepActions = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'New-SupervisorSleepActions' }, $true)
$sleepTable = $sleepActions.Find({ param($n) $n -is [System.Management.Automation.Language.HashtableAst] }, $true)
$getTimers = @($sleepTable.KeyValuePairs | Where-Object { $_.Item1.Extent.Text -eq 'GetTimers' })[0].Item2.Extent.Text
Assert-True 'GetTimers супервизора отдаёт роутеру Get-ChatRouterTimerCount' ($getTimers -match '\$row\.ChatRouter\)\s*\{\s*return Get-ChatRouterTimerCount')
$log = New-Log $tokens
$state = New-SleepState
$actions = New-FakeActions $log $empty
$actions.GetTimers = { param($row) if ($row.ChatRouter) { Get-ChatRouterTimerCount } else { Get-ClaudeTimerCount $null } }
$router = New-IdleRow 'A' $t.AddHours(-23) $t.AddDays(-2)
$router | Add-Member -NotePropertyName ChatRouter -NotePropertyValue $true
[void](Update-SleepState $state @($router) $t $config $actions)
Assert-Equal 'роутер, чьи чаты спят сутки, уснул' (($log.Stopped) -join ',') 'A'

Write-Host 'Кого поднимать при запуске панели:' -ForegroundColor Cyan

# Вопрос оператора 03.09.2026: «если у меня будет 100-150 агентов, а панель
# поднимает всех сразу — компьютер просто умрёт». Он прав: засыпание по простою
# наступает через полчаса, а память кончается в первые секунды.
$fleet150 = @(1..150 | ForEach-Object { [pscustomobject]@{ Kind = 'Claude'; Name = "a$_" } })

Assert-Equal 'при включённом сне не поднимаем никого' (@(Select-StartupLaunchSet $fleet150 $true 12)).Count 0
Assert-Equal 'даже одного агента не поднимаем' (@(Select-StartupLaunchSet @($fleet150[0]) $true 12)).Count 0

# Выключенный сон — прежнее поведение, но с потолком: без него полторы сотни
# агентов по-прежнему убивали бы машину, просто молча.
Assert-Equal 'без сна поднимаем не больше предела' (@(Select-StartupLaunchSet $fleet150 $false 12)).Count 12
Assert-Equal 'малый флот поднимается целиком' (@(Select-StartupLaunchSet @($fleet150[0..4]) $false 12)).Count 5
Assert-Equal 'ровно по границе — целиком' (@(Select-StartupLaunchSet @($fleet150[0..11]) $false 12)).Count 12
Assert-Equal 'предел 0 означает без ограничения' (@(Select-StartupLaunchSet $fleet150 $false 0)).Count 150
Assert-Equal 'пустой флот — пустой набор' (@(Select-StartupLaunchSet @() $false 12)).Count 0

# Человек, не увидевший ни одной поднятой вкладки, решит, что панель сломалась.
# Молчание тут хуже строки на экране.
Assert-True 'при сне объясняем, почему пусто' `
    ((Get-StartupLaunchNotice 150 0 $true 12).Contains('спящими'))
Assert-True 'при упоре в предел говорим об этом' `
    ((Get-StartupLaunchNotice 150 12 $false 12).Contains('предел'))
Assert-Equal 'когда подняли всех — молчим' (Get-StartupLaunchNotice 5 5 $false 12) ''

# Служба (агент-секретарь) в экономию сна не входит: она не ждёт задачи, а слушает
# чужие сообщения, и уснувшая просто их не услышит. Стоит она при этом мало —
# один процесс на всех собеседников.
$service = [pscustomobject]@{ Kind = 'Секретарь'; Name = 'сек'; AlwaysOn = $true }
Assert-Equal 'служба поднимается даже при включённом сне' `
    (@(Select-StartupLaunchSet (@($service) + $fleet150) $true 12)).Count 1
Assert-Equal 'и это именно она' `
    (@(Select-StartupLaunchSet (@($service) + $fleet150) $true 12)[0].Kind) 'Секретарь'
Assert-Equal 'при выключенном сне служба не съедает предел' `
    (@(Select-StartupLaunchSet (@($service) + $fleet150) $false 12)).Count 13

Write-Host 'Разбор неудавшегося запроса:' -ForegroundColor Cyan

# Найдено на живой панели 03.09.2026: у ЗАВЕРШЁННОЙ задачи Exception может быть
# пустым — у отменённой его нет вовсе. Обращение к методу пустого значения роняло
# не пробу, а ВСЮ панель: таблица рисовалась, следом ошибка, и пульт закрывался.
# Управление флотом не должно падать из-за неудачи одного сетевого запроса.
$cancelled = @{ Task = [pscustomobject]@{ IsCompleted = $true; Status = 'Canceled'; Exception = $null } }
$answer = Read-TelegramProbe $cancelled
Assert-True 'отменённый запрос разобран, а не уронил панель' ([bool]$answer.Done)
Assert-True 'и признан неудачей' (-not $answer.Ok)
Assert-True 'причина названа, а не пуста' ([bool]$answer.Error)

# Пустая причина без статуса — тоже не падение.
$blank = @{ Task = [pscustomobject]@{ IsCompleted = $true; Status = $null; Exception = $null } }
Assert-True 'без причины и без статуса — тоже не падаем' ([bool](Read-TelegramProbe $blank).Done)

# Незавершённый запрос по-прежнему означает «ещё рано», а не отказ.
$running = @{ Task = [pscustomobject]@{ IsCompleted = $false } }
Assert-True 'незавершённый запрос — это не ответ' (-not (Read-TelegramProbe $running).Done)

Write-Host ''
if ($failed -gt 0) {
    Write-Host ("ПРОВАЛЕНО: {0}, пройдено: {1}" -f $failed, $passed) -ForegroundColor Red
    exit 1
}
Write-Host ("Все проверки пройдены: {0}" -f $passed) -ForegroundColor Green
exit 0
