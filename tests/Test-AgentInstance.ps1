# Один экземпляр агента и сверка доступа при запуске — исполнением.
#
# 1. Секретарь, поднятый лаунчером прежней версии (в bridge.pid — номер powershell, а не
#    node), узнаётся: иначе панель подняла бы второго. Проверка на снимке процессов того
#    же вида.
# 2. Замок держит лаунчер: мьютекс виден из другого процесса, брошенный (лаунчер
#    убит) — свободен, второй каталог с тем же токеном — занят.
# 3. Настоящие лаунчеры: секретарь и Claude не поднимают второй экземпляр ни при
#    замке, ни при копии без замка; Claude при включённой 2FA откатывает
#    расширенный список, ставит плагину static и не поднимается с неодобренным.
# Всё во временных каталогах; claude — заглушка, мост секретаря — DryRun.

. (Join-Path $PSScriptRoot 'helpers\StrictCommands.ps1')
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path $PSScriptRoot -Parent
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
# Тексты проверяются по-русски: язык панели закреплён, а не взят из settings.json машины.
Set-PanelLanguageOverride 'ru'

$failed = 0
$passed = 0
function Assert-Equal([string]$Name, $Actual, $Expected) {
    if ("$Actual" -ceq "$Expected") { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}: ждали '{1}', получили '{2}'" -f $Name, $Expected, $Actual) -ForegroundColor Red }
}
function Assert-True([string]$Name, [bool]$Actual) { Assert-Equal $Name $Actual $true }

$root = New-TestTempDir 'ac-instance'
$saved = @{}
foreach ($name in @('AGENT_CONSOLE_HOME', 'AGENT_CONSOLE_CLAUDE_CHANNELS', 'AGENT_CONSOLE_CODEX_CHANNELS', 'AGENT_CONSOLE_SECRETARY_HOME', 'AGENT_CONSOLE_INSTANCE_WAIT_SECONDS', 'AGENT_CONSOLE_TELEGRAM_API', 'AGENT_CONSOLE_PLUGIN_HOME', 'PATH')) { $saved[$name] = [Environment]::GetEnvironmentVariable($name) }
$env:AGENT_CONSOLE_HOME = Join-Path $root 'home'
$env:AGENT_CONSOLE_CLAUDE_CHANNELS = Join-Path $root 'channels'
$env:AGENT_CONSOLE_CODEX_CHANNELS = Join-Path $root 'codex'
$env:AGENT_CONSOLE_SECRETARY_HOME = Join-Path $root 'secretary'
$env:AGENT_CONSOLE_INSTANCE_WAIT_SECONDS = '1'
# Поддельный адрес: сообщения владельцу в этом тесте уходить не должны никуда.
$env:AGENT_CONSOLE_TELEGRAM_API = 'http://127.0.0.1:9'
# Настоящий запуск лаунчера правит Telegram-плагин в профиле: в тесте — пустой профиль,
# иначе правку из непроверенной ветки получил бы настоящий плагин владельца.
$env:AGENT_CONSOLE_PLUGIN_HOME = Join-Path $root 'plugin-home'
$utf8 = New-Object Text.UTF8Encoding $false
$children = @()

function New-FakeProcess([int]$ProcessId, [int]$ParentId, [string]$Name, [string]$CommandLine, [datetime]$Created) {
    return [pscustomobject]@{ ProcessId = $ProcessId; ParentProcessId = $ParentId; Name = $Name; CommandLine = $CommandLine; CreationDate = $Created }
}

# Держатель замка — отдельный процесс: мьютекс повторно входим, и проверка из
# того же процесса видела бы его свободным.
function Start-LockHolder([string]$Dir, [string]$Token = '') {
    $ready = Join-Path $root ('ready-' + [guid]::NewGuid().ToString('N'))
    $script = Join-Path $root ('holder-' + [guid]::NewGuid().ToString('N') + '.ps1')
    $body = @"
. '$((Join-Path $repoRoot 'panel\agent-instance.ps1'))'
`$lock = Enter-AgentInstanceLock '$Dir' '$Token' 5
if (`$lock.Acquired) { Set-Content -LiteralPath '$ready' -Value 'ok' }
Start-Sleep -Seconds 60
"@
    [IO.File]::WriteAllText($script, $body, (New-Object Text.UTF8Encoding $true))
    $process = Start-Process powershell.exe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $script) -WindowStyle Hidden -PassThru
    $deadline = (Get-Date).AddSeconds(20)
    while (-not (Test-Path -LiteralPath $ready) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
    if (-not (Test-Path -LiteralPath $ready)) { throw 'держатель замка не поднялся' }
    $script:children += $process
    return $process
}

try {
    Write-Host 'Секретарь на снимке процессов (инцидент 31.10.2026):' -ForegroundColor Cyan
    $secDir = Join-Path $env:AGENT_CONSOLE_SECRETARY_HOME 'sec'
    New-Item -ItemType Directory -Force -Path $secDir | Out-Null
    $pidFile = Join-Path $secDir 'bridge.pid'
    Set-Content -LiteralPath $pidFile -Value '5000' -NoNewline -Encoding ascii
    $written = (Get-Item -LiteralPath $pidFile).LastWriteTime
    $old = $written.AddMinutes(-1)
    $incident = @{
        4000 = (New-FakeProcess 4000 1 'WindowsTerminal.exe' 'WindowsTerminal.exe' $old)
        5000 = (New-FakeProcess 5000 4000 'powershell.exe' "powershell.exe -NoProfile -File C:\repo\agents\secretary\launch.ps1 -AgentDir $secDir" $old)
        5001 = (New-FakeProcess 5001 5000 'node.exe' """C:\Program Files\nodejs\node.exe"" C:\repo\secretary-bridge\bridge.mjs $secDir" $old)
    }
    $found = Find-SecretaryBridgeProcess $incident $secDir
    Assert-Equal 'в bridge.pid номер лаунчера — служба всё равно найдена (node под ним)' $(if ($found) { $found.ProcessId } else { 'нет' }) 5001

    $reused = @{ 5000 = (New-FakeProcess 5000 1 'node.exe' 'node.exe C:\other\server.mjs' $written.AddMinutes(5)) }
    Assert-True 'номер переиспользован посторонним процессом — службы нет' (-not (Find-SecretaryBridgeProcess $reused $secDir))
    $lateBridge = @{ 5000 = (New-FakeProcess 5000 1 'node.exe' "node.exe C:\repo\secretary-bridge\bridge.mjs $secDir" $written.AddMinutes(5)) }
    $twoCopies = @{ 5001 = $incident[5001]; 6001 = (New-FakeProcess 6001 1 'node.exe' "node.exe C:\new\secretary-bridge\bridge.mjs $secDir" $old) }
    Assert-Equal 'две службы на один каталог видны обе — панель покажет ДУБЛЬ' (@(Find-SecretaryBridgeProcesses $twoCopies $secDir).ProcessId -join ',') '5001,6001'
    Assert-Equal 'служба без файла находится по командной строке' (Find-SecretaryBridgeProcess $lateBridge $secDir).ProcessId 5000
    $sibling = @{ 7 = (New-FakeProcess 7 1 'node.exe' "node.exe C:\repo\secretary-bridge\bridge.mjs $secDir-2" $old) }
    Remove-Item -LiteralPath $pidFile
    Assert-True 'каталог «…\sec-2» не принимается за «…\sec»' (-not (Find-SecretaryBridgeProcess $sibling $secDir))
    $slashes = @{ 8 = (New-FakeProcess 8 1 'node.exe' ("node.exe C:/repo/secretary-bridge/bridge.mjs ""{0}\""" -f $secDir.Replace('\', '/').ToUpperInvariant()) $old) }
    Assert-Equal 'регистр, прямые слэши, кавычки и хвостовой слэш не мешают' (Find-SecretaryBridgeProcess $slashes $secDir).ProcessId 8

    Write-Host 'Claude на снимке процессов:' -ForegroundColor Cyan
    $stateDir = Join-Path $env:AGENT_CONSOLE_CLAUDE_CHANNELS 'bot'
    New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
    Set-Content -LiteralPath (Join-Path $stateDir 'bot.pid') -Value '903' -NoNewline -Encoding ascii
    $tree = @{
        900 = (New-FakeProcess 900 1 'powershell.exe' 'powershell.exe -File C:\old\agents\claude\bot\launch.ps1' $old)
        901 = (New-FakeProcess 901 900 'claude.exe' 'claude.exe "роль" --channels plugin:telegram' $old)
        902 = (New-FakeProcess 902 901 'bun.exe' 'bun run --cwd C:/x/telegram/0.0.7 start' $old)
        903 = (New-FakeProcess 903 902 'bun.exe' 'C:\x\bun.exe server.ts' $old)
    }
    $hit = Find-ClaudeAgentProcess $tree $stateDir $null
    Assert-Equal 'сессия найдена по плагину из bot.pid — кто бы её ни поднял' "$($hit.Reason)|$($hit.Process.ProcessId)" 'bot.pid|901'
    $orphan = @{ 903 = $tree[903] }
    Assert-Equal 'плагин без claude над ним — сирота' (Find-ClaudeAgentProcess $orphan $stateDir $null).Reason 'orphan'
    Remove-Item -LiteralPath (Join-Path $stateDir 'bot.pid')
    $byWindow = Find-ClaudeAgentProcess $tree $stateDir { param($line) $line -like '*\agents\claude\bot\launch.ps1*' }
    Assert-Equal 'без bot.pid — по окну лаунчера' "$($byWindow.Reason)|$($byWindow.Process.ProcessId)" 'launcher|901'
    Assert-True 'чужое окно не подходит' (-not (Find-ClaudeAgentProcess $tree $stateDir { param($line) $line -like '*other-bot*' }))

    Write-Host 'Имя замка бота — по .env, как его пишет панель:' -ForegroundColor Cyan
    # Имя закреплено числом: рядом живут агенты, поднятые прежним лаунчером, и другое имя пустило бы вторую копию.
    $botLock = 'Local\AgentConsole-Agent-Bot-a75d33b563b35c44d6be6a3e00921233'
    $envDir = Join-Path $root 'envdir'
    New-Item -ItemType Directory -Force -Path $envDir | Out-Null
    $ordinary = [ordered]@{
        'одна строка' = "TELEGRAM_BOT_TOKEN=123456:LOCK-name_1`n"; 'CRLF' = "TELEGRAM_BOT_TOKEN=123456:LOCK-name_1`r`n"; 'без конца строки' = 'TELEGRAM_BOT_TOKEN=123456:LOCK-name_1'
        'среди других' = "# бот`nOTHER=1`nTELEGRAM_BOT_TOKEN=123456:LOCK-name_1`nTELEGRAM_BOT_TOKEN=second`n"; 'пробел в конце' = "TELEGRAM_BOT_TOKEN=123456:LOCK-name_1 `n"; 'BOM' = ([string][char]0xFEFF + "TELEGRAM_BOT_TOKEN=123456:LOCK-name_1`n")
    }
    foreach ($kind in $ordinary.Keys) {
        [IO.File]::WriteAllText((Join-Path $envDir '.env'), $ordinary[$kind], (New-Object Text.UTF8Encoding $false))
        Assert-Equal "${kind}: имя прежнее" (@(Get-AgentInstanceMutexNames $envDir (Get-ClaudeStateDirToken $envDir))[1]) $botLock
    }
    foreach ($line in @('TELEGRAM_BOT_TOKEN = 1:a', 'TELEGRAM_BOT_TOKEN= 1:a', 'telegram_bot_token=1:a', 'TELEGRAM_BOT_TOKEN=')) {
        [IO.File]::WriteAllText((Join-Path $envDir '.env'), $line, (New-Object Text.UTF8Encoding $false))
        Assert-Equal "«$line» плагин не видит — токена нет ни у лаунчера, ни у супервизора" ('{0}|{1}' -f (Get-ClaudeStateDirToken $envDir), (Read-AgentBotToken $envDir)) '|'
    }

    Write-Host 'Замок между процессами:' -ForegroundColor Cyan
    $lockDir = Join-Path $root 'lockdir'
    New-Item -ItemType Directory -Force -Path $lockDir | Out-Null
    Assert-Equal 'никто не держит — свободен' (Test-AgentInstanceLockHeld $lockDir) $false
    $holder = Start-LockHolder $lockDir 'TOKEN-A'
    Assert-Equal 'держатель в другом процессе виден' (Test-AgentInstanceLockHeld $lockDir) $true
    $second = Enter-AgentInstanceLock $lockDir 'TOKEN-A' 1
    Assert-Equal 'второй не получает замок' $second.Acquired $false
    Assert-Equal 'видно, кто держит' $second.Holder.pid $holder.Id
    $otherDir = Join-Path $root 'lockdir-2'
    New-Item -ItemType Directory -Force -Path $otherDir | Out-Null
    $sameToken = Enter-AgentInstanceLock $otherDir 'TOKEN-A' 1
    Assert-Equal 'другой каталог с тем же токеном — тоже занят' "$($sameToken.Acquired)|$($sameToken.Reason)" 'False|token'
    $otherToken = Enter-AgentInstanceLock $otherDir 'TOKEN-B' 1
    Assert-Equal 'другой каталог и другой токен — свободны' $otherToken.Acquired $true
    Exit-AgentInstanceLock $otherToken
    # Каталог взят, а бота ещё ждут: держатель каталога уже назван.
    $env:AGENT_CONSOLE_INSTANCE_WAIT_SECONDS = '20'
    $waiter = Start-Process powershell.exe -WindowStyle Hidden -PassThru -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ('". ''{0}''; $null = Enter-AgentInstanceLock ''{1}'' ''TOKEN-A''"' -f (Join-Path $repoRoot 'panel\agent-instance.ps1'), $otherDir))
    $script:children += $waiter
    $env:AGENT_CONSOLE_INSTANCE_WAIT_SECONDS = '1'
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline -and -not (Test-AgentInstanceLockHeld $otherDir)) { Start-Sleep -Milliseconds 100 }
    Start-Sleep -Milliseconds 500
    $known = Get-AgentHolderProcess (Get-AgentProcessSnapshotTable) $otherDir
    Assert-Equal 'лаунчер ждёт замок бота — держатель каталога известен' $(if ($known) { $known.ProcessId } else { 0 }) $waiter.Id
    Assert-Equal 'кто держит бота, по этому каталогу не узнать' $sameToken.Holder $null
    Stop-Process -Id $waiter.Id -Force; $waiter.WaitForExit()
    Stop-Process -Id $holder.Id -Force
    $holder.WaitForExit()
    Assert-Equal 'убитый держатель (брошенный мьютекс) замок не держит' (Test-AgentInstanceLockHeld $lockDir) $false
    $after = Enter-AgentInstanceLock $lockDir 'TOKEN-A' 1
    Assert-Equal 'после убитого держателя замок берётся' $after.Acquired $true
    Exit-AgentInstanceLock $after

    Write-Host 'Лаунчер секретаря:' -ForegroundColor Cyan
    [IO.File]::WriteAllText((Join-Path $secDir 'secretary.json'), '{"token":"123456789:SECRETARYTOKENxxxxxxxxxxxxxxxxxxxxxxx","operatorChatId":"1001"}', $utf8)
    $secLauncher = Join-Path $repoRoot 'agents\secretary\launch.ps1'
    $free = & $secLauncher -AgentDir $secDir -DryRun
    Assert-Equal 'никого нет — поднялся бы (DryRun)' "$($free.Started)|$($free.Access.State)" 'False|off'
    # Копия «без замка», как у прежнего лаунчера: настоящий node.exe с bridge.mjs и каталогом.
    $fakeBridgeDir = Join-Path $root 'old-bridge'
    New-Item -ItemType Directory -Force -Path $fakeBridgeDir | Out-Null
    $fakeBridge = Join-Path $fakeBridgeDir 'bridge.mjs'
    [IO.File]::WriteAllText($fakeBridge, 'setInterval(() => {}, 1000);', $utf8)
    $oldCopy = Start-Process node -ArgumentList @($fakeBridge, $secDir) -WindowStyle Hidden -PassThru
    $children += $oldCopy
    Start-Sleep -Milliseconds 700
    # Дочерний PowerShell говорит на языке панели (settings.json временного каталога —
    # английский по умолчанию): фразу проверяем на обоих языках, а свойство Started
    # итога DryRun — с учётом регистра (в английской фразе есть «started»).
    $output = $null | & powershell -NoProfile -ExecutionPolicy Bypass -File $secLauncher -AgentDir $secDir -DryRun 2>&1 | Out-String
    Assert-True 'копия без замка найдена — второй не поднимается' ($output -match 'уже работает|already running' -and $output -cnotmatch 'Started')
    Stop-Process -Id $oldCopy.Id -Force
    $oldCopy.WaitForExit()
    $holder = Start-LockHolder $secDir '123456789:SECRETARYTOKENxxxxxxxxxxxxxxxxxxxxxxx'
    $output = $null | & powershell -NoProfile -ExecutionPolicy Bypass -File $secLauncher -AgentDir $secDir -DryRun 2>&1 | Out-String
    Assert-True 'замок держит другой лаунчер — второй не поднимается' ($output -match 'уже запущен|already running' -and $output -cnotmatch 'Started')
    Stop-Process -Id $holder.Id -Force; $holder.WaitForExit()
    $output = $null | & powershell -NoProfile -ExecutionPolicy Bypass -File $secLauncher -AgentDir $secDir -DryRun 2>&1 | Out-String
    Assert-True 'негатив-контроль: без копии и без замка лаунчер доходит до запуска' ($output -match 'Started' -and $output -notmatch 'уже|already')

    Write-Host 'Лаунчер Claude: замок и 2FA (заглушка claude):' -ForegroundColor Cyan
    $work = Join-Path $root 'work'
    New-Item -ItemType Directory -Force -Path $work, (Join-Path $env:AGENT_CONSOLE_HOME 'agents\bot') | Out-Null
    $registry = [ordered]@{ version = 1; projects = @([ordered]@{ id = 'p'; name = 'P'; workDir = $work }); agents = @([ordered]@{ id = 'bot'; project = 'p'; purpose = 'Бот'; defaultModel = 'claude-opus-5-5' }) }
    Write-Utf8NoBomAtomic (Get-AgentConsoleConfigPath) (ConvertTo-Json -InputObject $registry -Depth 6)
    [IO.File]::WriteAllText((Join-Path $env:AGENT_CONSOLE_HOME 'agents\bot\prompt.md'), "Роль.`n", $utf8)
    [IO.File]::WriteAllText((Join-Path $stateDir '.env'), "TELEGRAM_BOT_TOKEN=123456789:CLAUDETOKENxxxxxxxxxxxxxxxxxxxxxxxxxx`n", $utf8)
    $access = Join-Path $stateDir 'access.json'
    [IO.File]::WriteAllText($access, '{"dmPolicy":"allowlist","allowFrom":["1001"],"groups":{}}', $utf8)
    $stubDir = Join-Path $root 'stub'
    $marker = Join-Path $root 'claude-ran.txt'
    New-Item -ItemType Directory -Force -Path $stubDir | Out-Null
    [IO.File]::WriteAllText((Join-Path $stubDir 'claude.cmd'), "@echo mode=%TELEGRAM_ACCESS_MODE%> ""$marker""`r`n@set TELEGRAM_APPROVED> ""$marker.approved"" 2>nul`r`n@exit /b 0`r`n", (New-Object Text.ASCIIEncoding))
    $env:PATH = "$stubDir;$($saved['PATH'])"
    $claudeLauncher = Join-Path $repoRoot 'agents\claude\launch.ps1'
    function Invoke-ClaudeLauncher {
        Remove-Item -LiteralPath $marker -Force -ErrorAction SilentlyContinue
        $savedPreference = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try { $out = $null | & powershell -NoProfile -ExecutionPolicy Bypass -File $claudeLauncher -AgentId 'bot' 2>&1 | Out-String }
        finally { $ErrorActionPreference = $savedPreference }
        return [pscustomobject]@{ Exit = $LASTEXITCODE; Ran = (Test-Path -LiteralPath $marker); Mode = $(if (Test-Path -LiteralPath $marker) { (Get-Content -LiteralPath $marker -Raw).Trim() } else { '' }); Output = $out }
    }

    $holder = Start-LockHolder $stateDir
    $run = Invoke-ClaudeLauncher
    Assert-True 'замок держит другой лаунчер — claude не запущен' (-not $run.Ran)
    Assert-Equal 'отказ второму — штатный выход, не ошибка' $run.Exit 0
    Assert-True 'причина записана в launch.log, а журнал работающего не стёрт' ((Read-Utf8Text (Join-Path $stateDir 'launch.log')) -match 'второй экземпляр не поднят')
    Stop-Process -Id $holder.Id -Force; $holder.WaitForExit()
    $run = Invoke-ClaudeLauncher
    Assert-Equal 'негатив-контроль: без замка claude запускается; без 2FA плагин не static' "$($run.Ran)|$($run.Mode)" 'True|mode='

    # 2FA: включение и одобрение текущего списка — ядром на node, как это делает guard-cli.
    $enroll = Join-Path $root 'enroll.mjs'
    $guardUrl = ([Uri](Join-Path $repoRoot 'console-core\guard.mjs')).AbsoluteUri
    $totpUrl = ([Uri](Join-Path $repoRoot 'console-core\totp.mjs')).AbsoluteUri
    [IO.File]::WriteAllText($enroll, @"
import { beginEnrollment, confirmEnrollment, readProjection, writeApproval } from '$guardUrl';
import { base32Decode, totp } from '$totpUrl';
const { secret } = beginEnrollment(process.env, { ownerUserId: '1001' });
confirmEnrollment(process.env, totp(base32Decode(secret), Date.now() / 1000));
writeApproval(process.env, 'claude', 'bot', readProjection('claude', 'bot').projection, 'test');
"@, $utf8)
    & node $enroll
    Assert-True '2FA включена' (Test-AgentAccessGuardEnrolled)

    $run = Invoke-ClaudeLauncher
    Assert-Equal 'одобренный список: запуск, плагин читает список один раз (static)' "$($run.Ran)|$($run.Mode)" 'True|mode=static'
    $approvedLine = 'TELEGRAM_APPROVED_ACCESS={"dmPolicy":"allowlist","allowFrom":["1001"],"groups":{},"mentionPatterns":[]}'
    Assert-Equal 'плагин получает ровно сверенный список (список из одного — остаётся списком)' (Get-Content -LiteralPath "$marker.approved" -Raw).Trim() $approvedLine

    [IO.File]::WriteAllText($access, '{"dmPolicy":"allowlist","allowFrom":["1001","6666"],"groups":{},"ackReaction":"x"}', $utf8)
    $run = Invoke-ClaudeLauncher
    $now = Read-Utf8Text $access | ConvertFrom-Json
    Assert-Equal 'расширение в обход панели: агент поднят, но со старым списком' "$($run.Ran)|$(@($now.allowFrom) -join ',')|$($now.ackReaction)" 'True|1001|x'
    Assert-Equal 'и в переданном списке вписанного нет' (Get-Content -LiteralPath "$marker.approved" -Raw).Trim() $approvedLine
    Assert-True 'изменение отложено для владельца' (Test-Path -LiteralPath (Join-Path $env:AGENT_CONSOLE_HOME 'security\pending\claude-bot.json'))

    $dry = & $claudeLauncher -AgentId 'bot' -DryRun
    Assert-Equal 'DryRun видит одобренный список и static' "$($dry.Access.State)|$($dry.AccessMode)" 'approved|static'

    # Неодобренный: одобрение «стёрто» (у агента нет записи) — запуск запрещён.
    $approvedFile = Join-Path $env:AGENT_CONSOLE_HOME 'security\approved.json'
    $approvedText = Read-Utf8Text $approvedFile
    [IO.File]::WriteAllText($approvedFile, '{"version":1,"entries":{}}', $utf8)
    $run = Invoke-ClaudeLauncher
    Assert-Equal 'неодобренный список: claude не запущен, выход с ошибкой' "$($run.Ran)|$($run.Exit)" 'False|1'

    # Супервизор (panel\launch-all.ps1) видит то же: строка «ДОСТУП НЕ ОДОБРЕН», а
    # не «закрыт». -Once ничего не запускает; каталоги — временные.
    # Отдельный процесс берёт язык панели из settings.json временного дома.
    [IO.File]::WriteAllText((Join-Path $env:AGENT_CONSOLE_HOME 'settings.json'), '{"language":"ru"}', (New-Object Text.UTF8Encoding $false))
    # Вывод дочернего PowerShell — в UTF-8 с обеих сторон: кодовая страница консоли CI (437)
    # кириллицу не передаёт, а в задании (Start-Job) консоли нет вовсе.
    $launchAll = (Join-Path $repoRoot 'panel\launch-all.ps1').Replace("'", "''")
    $savedEncoding = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
        $once = $null | & powershell -NoProfile -ExecutionPolicy Bypass -Command "[Console]::OutputEncoding = New-Object Text.UTF8Encoding `$false; & '$launchAll' -Once" 2>&1 | Out-String
    } finally { [Console]::OutputEncoding = $savedEncoding }
    Assert-True 'супервизор: неодобренный агент — «ДОСТУП НЕ ОДОБРЕН»' ($once -match '(?m)^Claude\s+bot\s.*ДОСТУП НЕ ОДОБРЕН')

    Write-Host 'Супервизор: start уважает замок и сверку доступа; «Запустить всех» нет:' -ForegroundColor Cyan
    # Настоящие функции супервизора; вкладки терминала не открываются — Start-AgentTabs записывает, что открыл бы.
    function Get-ProcessSnapshot { return [pscustomobject]@{ ById = (Get-AgentProcessSnapshotTable) } }
    function Send-SupervisorPulse { }
    $script:lockHeldSince = @{}; $script:agentSeenAt = @{}; $script:supervisorProblems = @{}
    $launchGraceSeconds = 120
    $script:opened = @()
    function Start-AgentTabs([object[]]$Tabs) { $script:opened += @($Tabs) }
    $script:launchRequestedAt = @{}
    # Пауза агентов (agent-pause.ps1): подъёма после паузы здесь нет.
    function Stop-PauseResumeOf([object[]]$Rows) { return @() }
    $startupLaunchLimit = 12
    $fakeLauncher = Join-Path $root 'fake-launch.ps1'
    Set-Content -LiteralPath $fakeLauncher -Value '#'
    $heldDir = Join-Path $root 'held-agent'; $freeDir = Join-Path $root 'free-agent'
    New-Item -ItemType Directory -Force -Path $heldDir, $freeDir | Out-Null
    $mkRow = { param($dir, $code) [pscustomobject]@{ Key = $dir; Dir = $dir; Бот = (Split-Path $dir -Leaf); Провайдер = 'Claude'; Title = 't'; Launcher = $fakeLauncher; Arguments = @(); ProcessId = 0; Disabled = $false; StateCode = $code } }
    $held = & $mkRow $heldDir 'closed'
    $free = & $mkRow $freeDir 'closed'
    $blockedRow = & $mkRow (Join-Path $root 'blocked-agent') 'access-blocked'
    $holder = Start-LockHolder $heldDir
    $thrown = $null
    $began = Get-Date
    try { Start-AgentFromRow $held -Unattended } catch { $thrown = $_ }
    Assert-True 'автомат занятого замка не ждёт' (((Get-Date) - $began).TotalSeconds -lt 5)
    Assert-True 'отказ по замку узнаётся по виду (подъём после паузы: уже запускается)' ($thrown -and (Test-AgentLockedError $thrown))
    $r = Invoke-PanelActionSafely 'start' $held '' @($held) -Unattended
    Assert-True 'и в ответе на действие таймера — тоже: просьбу он не снимает' ($r.Locked -and -not $r.Ok)
    $script:lockHeldSince[$heldDir] = (Get-Date).AddMinutes(-1)   # держат давно, и держатель — не лаунчер панели
    $r = Invoke-PanelActionSafely 'start' $held '' @($held)
    Assert-True 'start: замок держит чужой лаунчер — вкладка не открыта, причина названа' ($script:opened.Count -eq 0 -and -not $r.Ok -and $r.Message -match 'уже запущен')
    # «Запустить всех» нет: разом поднятый флот кладёт машину.
    # Супервизор такого действия не знает — ни с клавиши, ни из веб-команды.
    $r = Invoke-PanelActionSafely 'start-all' $null '' @($held, $free, $blockedRow)
    Assert-True 'start-all: такого действия нет, никто не поднят' ((-not $r.Ok) -and $script:opened.Count -eq 0)
    $r = Invoke-PanelActionSafely 'start' $blockedRow '' @($blockedRow)
    $failedBlocked = (-not $r.Ok) -and ($r.Message -match 'не одобрен') -and ($script:opened.Count -eq 0)
    Assert-True 'start: неодобренный — отказ с причиной (сон и расписание идут тем же путём)' $failedBlocked
    $r = Invoke-PanelActionSafely 'start' $free '' @($held, $free, $blockedRow)
    Assert-Equal 'негатив-контроль: свободный агент поднимается, и только он' $script:opened.Count 1
    # Второй повод, пока лаунчер первого ещё не взял замок: автомат ждёт, человек — запускает.
    $thrown = $null
    try { Start-AgentFromRow $free -Unattended } catch { $thrown = $_ }
    Assert-True 'запуск уже отдан — второй автомат лаунчер не открывает и попробует позже' ($script:opened.Count -eq 1 -and $thrown -and (Test-AgentLockedError $thrown))
    $script:launchRequestedAt[$freeDir] = (Get-Date).AddSeconds(-$launchGraceSeconds)
    Set-AgentOperatorStop $freeDir
    Start-AgentFromRow $free -Unattended
    Assert-True 'срок запуска вышел — открывает; отметку «остановлен человеком» подъём снял' ($script:opened.Count -eq 2 -and -not (Test-AgentOperatorStop $freeDir))
    Set-AgentOperatorStop $heldDir
    try { Start-AgentFromRow $held -Unattended } catch { }
    Assert-True 'подъём не состоялся — отметка на месте' (Test-AgentOperatorStop $heldDir)
    Stop-Process -Id $holder.Id -Force; $holder.WaitForExit()
    $script:opened = @()
    Invoke-PanelActionSafely 'start' $held '' @($held) | Out-Null
    Assert-Equal 'негатив-контроль: замок снят — start открывает вкладку' $script:opened.Count 1
    # «Остановить → Всё»: quit agents гасит агентов и выходит одним действием.
    $script:stoppedRows = @()
    function Stop-AgentFromRow($Row, [switch]$Drain, [switch]$NoWait, [switch]$Kill) { $script:stoppedRows += $Row.Key }
    function Test-AgentProcessGone($Handle) { return $true }
    function Set-AgentOperatorIntent($Row, [bool]$Stopped) { }
    function Test-RowAlive($Row) { return $Row.Key -eq $script:aliveKey }
    $script:aliveKey = $heldDir
    $r = Invoke-PanelAction 'quit' $null 'agents' @($held, $free)
    Assert-True 'quit agents: живой агент остановлен, супервизор выходит' ($r.Quit -and $r.Ok -and ($script:stoppedRows -join ',') -eq $heldDir)
    $script:stoppedRows = @()
    $r = Invoke-PanelAction 'quit' $null '' @($held, $free)
    Assert-True 'quit без agents: агенты работают дальше' ($r.Quit -and $script:stoppedRows.Count -eq 0)
    # Дело самой панели (/liver в Telegram): супервизор передаёт его ядру, ответ — его же.
    $script:nodeAnswer = [pscustomobject]@{ ok = $true; message = 'начато' }
    function Invoke-NodeJson([string[]]$Arguments, $InputObject = $null, [int]$TimeoutSeconds = 30) { $script:nodeArguments = $Arguments; return $script:nodeAnswer }
    $r = Invoke-PanelAction 'liver' $null 'restart:AAAAAAAAAAAAAAAA:claude:cook' @($held)
    Assert-True 'liver: дело отдано ядру, супервизор работает дальше' ($r.Ok -and -not $r.Quit -and $r.Message -eq 'начато' -and (Split-Path $script:nodeArguments[0] -Leaf) -eq 'liver-job-cli.mjs' -and $script:nodeArguments[1] -eq 'restart:AAAAAAAAAAAAAAAA:claude:cook')
    $script:nodeAnswer = $null
    $r = Invoke-PanelAction 'liver' $null 'restart:AAAAAAAAAAAAAAAA:claude:cook' @($held)
    Assert-True 'liver: node не ответил — отказ, а не «начато»' (-not $r.Ok -and $r.Message)
    . (Get-RealFunction 'Invoke-NodeJson')
    [IO.File]::WriteAllText($approvedFile, $approvedText.Replace('"1001"', '"6666"'), $utf8)
    $run = Invoke-ClaudeLauncher
    Assert-Equal 'подделанное одобрение: claude не запущен' $run.Ran $false

    # Сверка не выполнилась (нет node в PATH) при включённой 2FA — запуска нет.
    [IO.File]::WriteAllText($approvedFile, $approvedText, $utf8)
    $savedPath = $env:PATH
    $env:PATH = "$stubDir;$PSHOME;$env:SystemRoot\system32;$env:SystemRoot"
    $run = Invoke-ClaudeLauncher
    $env:PATH = $savedPath
    Assert-Equal 'без node сверка не выполнена — при 2FA агент не поднимается' $run.Ran $false
}
finally {
    foreach ($child in $children) { Stop-Process -Id $child.Id -Force -ErrorAction SilentlyContinue }
    foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
    Start-Sleep -Milliseconds 300
    if (-not (Remove-TestTempDir $root)) { $script:failed++ }
}

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed) -ForegroundColor $(if ($failed) { 'Red' } else { 'Green' })
if ($failed) { exit 1 }
