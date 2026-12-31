# Один экземпляр агента на каталог состояния и на токен бота.
#
# Инцидент 31.10.2026: панель перезапустили новой версией, она не узнала
# секретаря, поднятого старой, и подняла второго — два getUpdates на один токен
# («Conflict: terminated by other getUpdates request»), а bridge.pid перезаписан
# номером второго. Причина конкретного случая — разные представления о том, ЧЕЙ
# номер лежит в bridge.pid (лаунчер писал свой, панель ждала node.exe). Но класс
# шире: «жив ли агент» решала ПАНЕЛЬ по косвенным признакам (номер в файле,
# командная строка окна), а лаунчер поднимал агента, не спрашивая никого. Любое
# расхождение признаков — другая версия панели, второй запускающий, ручной
# запуск — давало вторую копию.
#
# Поэтому замок держит САМ лаунчер — тот, кто запускает потребителя токена:
#
# - именованный мьютекс на каталог состояния и второй — на токен бота (два
#   каталога с одним токеном тоже дерутся). Мьютекс держится, пока жив процесс
#   лаунчера, и снимается ядром, если лаунчер убили: «файл-замок от мёртвого»
#   не бывает. В имени — хэш, не путь и не токен;
# - копии, поднятые ДО появления замка (старые лаунчеры, старая панель), мьютекса
#   не держат. Их лаунчер ищет по самому потребителю токена: node.exe с
#   bridge.mjs и этим каталогом в командной строке; Telegram-плагин (bun.exe),
#   чей номер записан в bot.pid каталога; claude.exe под окном нашего лаунчера.
#   Номер из файла принимается, только если процесс создан НЕ ПОЗЖЕ записи файла:
#   Windows переиспользует номера, и новый посторонний процесс с тем же номером
#   создан позже.

. (Join-Path $PSScriptRoot 'agent-job.ps1')

function Get-AgentInstanceHash([string]$Text) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $bytes = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Text)) } finally { $sha.Dispose() }
    return (-join ($bytes[0..15] | ForEach-Object { $_.ToString('x2') }))
}

function Get-AgentInstancePathKey([string]$Path) {
    return ([IO.Path]::GetFullPath($Path).TrimEnd('\', '/')).ToLowerInvariant()
}

# Двойник для службы Node — agentInstanceMutexNames (console-core/platform/win-mutex.mjs): имена
# одни у обоих, их держит tests/test-platform-win-mutex.mjs (золотой набор и исполнение здесь).
function Get-AgentInstanceMutexNames([string]$StateDir, [string]$Token = '') {
    $names = @('Local\AgentConsole-Agent-Dir-' + (Get-AgentInstanceHash ('dir|' + (Get-AgentInstancePathKey $StateDir))))
    if ($Token -and $Token.Trim()) { $names += 'Local\AgentConsole-Agent-Bot-' + (Get-AgentInstanceHash ('bot|' + $Token.Trim())) }
    return $names
}

function Test-AbandonedMutexError($ErrorRecord) {
    $exception = $ErrorRecord.Exception
    while ($exception) {
        if ($exception -is [Threading.AbandonedMutexException]) { return $true }
        $exception = $exception.InnerException
    }
    return $false
}

# Брошенный мьютекс (лаунчер убили) — свободный: ядро уже отдало его нам.
function Enter-NamedMutex([string]$Name, [int]$TimeoutMilliseconds) {
    $mutex = New-Object Threading.Mutex($false, $Name)
    $owned = $false
    try { $owned = $mutex.WaitOne($TimeoutMilliseconds) }
    catch { if (Test-AbandonedMutexError $_) { $owned = $true } else { $mutex.Dispose(); throw } }
    if (-not $owned) { $mutex.Dispose(); return $null }
    return $mutex
}

# Токен бота Claude-агента — только для имени замка (в имени — хэш, не токен).
function Get-ClaudeStateDirToken([string]$StateDir) {
    $file = Join-Path $StateDir '.env'
    if (-not (Test-Path -LiteralPath $file)) { return '' }
    $line = @([IO.File]::ReadAllLines($file) | Where-Object { $_ -like 'TELEGRAM_BOT_TOKEN=*' })[0]
    if (-not $line) { return '' }
    return $line.Substring('TELEGRAM_BOT_TOKEN='.Length).Trim()
}

function Get-AgentInstanceHolderFile([string]$StateDir) { return (Join-Path $StateDir 'instance.json') }

function Read-AgentInstanceHolder([string]$StateDir) {
    $file = Get-AgentInstanceHolderFile $StateDir
    if (-not (Test-Path -LiteralPath $file)) { return $null }
    try { return (Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null }
}

# Ждём, а не сразу отказываем: при перезапуске из панели прежний лаунчер ещё
# убирает процессы агента, и мгновенный отказ оставил бы агента лежать.
function Get-AgentInstanceWaitSeconds {
    # Переменная — только для проверок: им незачем ждать отказа весь срок.
    if ($env:AGENT_CONSOLE_INSTANCE_WAIT_SECONDS -match '^\d+$') { return [int]$env:AGENT_CONSOLE_INSTANCE_WAIT_SECONDS }
    return Get-AgentLockWaitSeconds
}

function Write-AgentInstanceHolder([string]$StateDir, [string]$Launcher) {
    if (-not (Test-Path -LiteralPath $StateDir)) { return }
    $info = [ordered]@{ pid = $PID; started = (Get-Process -Id $PID).StartTime.ToString('o'); launcher = $Launcher }
    try { [IO.File]::WriteAllText((Get-AgentInstanceHolderFile $StateDir), (ConvertTo-Json -InputObject $info -Compress), (New-Object Text.UTF8Encoding $false)) } catch { }   # замок держит мьютекс, файл — для человека и панели
}

function Enter-AgentInstanceLock([string]$StateDir, [string]$Token = '', [int]$WaitSeconds = (Get-AgentInstanceWaitSeconds)) {
    $deadline = (Get-Date).AddSeconds($WaitSeconds)
    $held = @()
    foreach ($name in (Get-AgentInstanceMutexNames $StateDir $Token)) {
        $left = [Math]::Max(0, [int]($deadline - (Get-Date)).TotalMilliseconds)
        $mutex = Enter-NamedMutex $name $left
        if (-not $mutex) {
            foreach ($m in $held) { try { $m.ReleaseMutex() } catch { }; $m.Dispose() }
            return [pscustomobject]@{
                Acquired = $false; Mutexes = @(); Reason = $(if ($name -like '*-Bot-*') { 'token' } else { 'dir' })
                Holder = $(if ($held.Count -eq 0) { Read-AgentInstanceHolder $StateDir })   # кто держит бота в другом каталоге, здесь не записано
            }
        }
        $held += $mutex
        # Каталог взят — сразу назвать держателя: замка бота лаунчер ещё может ждать, и всё это время
        # панель должна знать, чей он. Не дождался — замок каталога свободен, и файл ничего не значит.
        if ($held.Count -eq 1) { Write-AgentInstanceHolder $StateDir ([string]$MyInvocation.PSCommandPath) }
    }
    return [pscustomobject]@{ Acquired = $true; Mutexes = $held; Reason = ''; Holder = $null }
}

function Exit-AgentInstanceLock($Lock) {
    if (-not $Lock) { return }
    # Процессы агента — до снятия замка: новый экземпляр не встанет, пока уборка не кончилась.
    try { Exit-AgentJob $Lock } catch { }   # уборка вспомогательна: замок снимается в любом случае
    foreach ($m in @($Lock.Mutexes)) { try { $m.ReleaseMutex() } catch { }; $m.Dispose() }
}

# Для панели: держит ли кто-то замок каталога. Только из ДРУГОГО процесса, чем
# держатель: мьютекс повторно входим, и держатель увидел бы его свободным.
function Test-AgentInstanceLockHeld([string]$StateDir) {
    # @(): из функции одиночный массив приходит строкой, и [0] дал бы первую БУКВУ.
    $name = @(Get-AgentInstanceMutexNames $StateDir)[0]
    $mutex = $null
    if (-not [Threading.Mutex]::TryOpenExisting($name, [ref]$mutex)) { return $false }
    try {
        $got = $false
        try { $got = $mutex.WaitOne(0) } catch { if (Test-AbandonedMutexError $_) { $got = $true } else { throw } }
        if ($got) { $mutex.ReleaseMutex(); return $false }
        return $true
    }
    finally { $mutex.Dispose() }
}

# Отказ запуска из-за занятого замка — своим видом: автомат (сон, расписание, таймеры, подъём после паузы)
# повторит попытку, а не запишет сбой.
function New-AgentLockedError([string]$Message) {
    $failure = New-Object InvalidOperationException $Message
    $failure.Data['LiverAgentLocked'] = $true
    return $failure
}
function Test-AgentLockedError($ErrorRecord) { return [bool]$ErrorRecord.Exception.Data['LiverAgentLocked'] }

# --- Копии, поднятые без замка ------------------------------------------------
#
# Снимок — хэш-таблица ProcessId -> объект Win32_Process (Name, ProcessId,
# ParentProcessId, CommandLine, CreationDate). Функции чистые: тесты подают
# поддельный снимок.

# Что запущено командной строкой: Script — скрипт («\»), Rest — всё за ним; не скрипт — $null.
# Скрипт — только на своём месте, за программой и её флагами, а не где-то в строке: в ней бывает
# текст роли и файл, над которым работает команда. Полный разбор — console-core\platform\command-line.mjs;
# здесь — вид строк, которыми панель запускает лаунчеры (-File) и мосты.
$script:programWord = '(?s)^\s*(?:"[^"]*"|[a-z]:[^":]*?\.(?:exe|com)(?=\s)|[^\s"]+)'
$script:scriptWord = '(?<script>"[^"]*"|[^\s"-][^\s"]*)(?=\s|$)(?<rest>.*)$'
# Параметры со значением — отдельными словами, те же списки, что PS_VALUE_FLAGS и NODE_VALUE_FLAGS там.
# -Command, -EncodedCommand и их сокращения (-Comm, -c, -ec), как -e и --test у Node, скрипта не называют.
# Регистр флагов Node важен: -C — условия (со значением), -c — проверка без запуска.
$script:psValueFlag = '(?:ex|ep|w|v|inp|if|o|config|ps)\w*'
$script:nodeValueFlag = '(?:-r|--require|--import|--loader|--experimental-loader|-C|--conditions|--input-type|--title)'
$script:flagValue = '\s+(?:"[^"]*"|[^\s"]+)'
$script:launchPatterns = @{
    'powershell' = $script:programWord + "(?:\s+[-/](?:$($script:psValueFlag)$($script:flagValue)|(?!$($script:psValueFlag)(?:\s|`$)|(?:f|fi|fil|file|e)(?:\s|`$)|c|ec|en)\w+))*\s+[-/]f(?:i(?:le?)?)?\s+" + $script:scriptWord
    'node'       = $script:programWord + "(?:\s+(?-i:$($script:nodeValueFlag)$($script:flagValue)|(?!$($script:nodeValueFlag)(?:\s|`$)|(?:-e|--eval|-p|--print|-pe|-c|--check|--test|--run)(?:=|\s|`$))-(?:[^\s`"]|`"[^`"]*`")+))*\s+" + $script:scriptWord
}
function Get-LaunchedScript([string]$CommandLine, [ValidateSet('powershell', 'node')][string]$Program) {
    if ($CommandLine -notmatch $script:launchPatterns[$Program]) { return $null }
    $rest = $Matches['rest']
    return [pscustomobject]@{ Script = (Get-PlainScript $Matches['script'].Trim('"').Replace('/', '\')); Rest = $rest }
}

# Параметр лаунчера среди слов за скриптом: '-AgentId' → id; нет — ''.
function Get-LauncherParameter($Launch, [string]$Name) {
    if ($Launch -and $Launch.Rest -match ('(?:^|\s){0}\s+("[^"]*"|[^\s"]+)(?=\s|$)' -f [regex]::Escape($Name))) { return $Matches[1].Trim('"') }
    return ''
}

# Скрипт без «.» и «..» в пути; относительный остаётся относительным.
function Get-PlainScript([string]$Script) {
    if ($Script -notmatch '(?:^|\\)\.\.?(?:\\|$)') { return $Script }
    $parts = New-Object System.Collections.Generic.List[string]
    foreach ($part in $Script.Split('\')) {
        if ($part -eq '.') { continue }
        if ($part -eq '..' -and $parts.Count -gt 0 -and $parts[$parts.Count - 1] -notmatch '^(?:\.\.|[a-z]:|)$') { $parts.RemoveAt($parts.Count - 1); continue }
        $parts.Add($part)
    }
    return ($parts -join '\')
}

# Один ли это путь: регистр, вид косых, «..» и косая в конце не важны. Относительный — не сравнить:
# рабочая папка чужого процесса неизвестна (такого агента находит замок — Get-HeldAgentProcesses).
function Test-SamePath([string]$Left, [string]$Right) {
    foreach ($path in @($Left, $Right)) { if ($path -notmatch '^(?:[a-z]:)?[\\/]') { return $false } }
    try { return (Get-AgentInstancePathKey $Left) -eq (Get-AgentInstancePathKey $Right) } catch { return $false }   # не путь: знаки, которых в нём не бывает
}

function Get-ProcessCreation($Process) {
    if (-not $Process -or -not $Process.CreationDate) { return $null }
    if ($Process.CreationDate -is [datetime]) { return $Process.CreationDate }
    try { return [Management.ManagementDateTimeConverter]::ToDateTime([string]$Process.CreationDate) } catch { return $null }
}

# Номер из файла: процесс жив, нужного вида и создан не позже записи файла.
function Get-PidFileProcess($Snapshot, [string]$PidFile, [string[]]$Names) {
    if (-not (Test-Path -LiteralPath $PidFile)) { return $null }
    $raw = ''
    try { $raw = (Get-Content -LiteralPath $PidFile -Raw).Trim() } catch { return $null }
    if ($raw -notmatch '^\d+$') { return $null }
    $process = $Snapshot[[int]$raw]
    if (-not $process -or $Names -notcontains [string]$process.Name) { return $null }
    $created = Get-ProcessCreation $process
    $written = (Get-Item -LiteralPath $PidFile).LastWriteTime
    if ($created -and $created -gt $written.AddSeconds(2)) { return $null }
    return $process
}

# Родитель по снимку; номер родителя достался процессу моложе ребёнка — родителя нет (Test-ProcessBornUnder).
function Get-ParentProcess($Snapshot, $Process) {
    $parent = $Snapshot[[int]$Process.ParentProcessId]
    if ($parent -and (Test-ProcessBornUnder $Process $parent)) { return $parent }
    return $null
}

function Get-AncestorProcess($Snapshot, $Process, [string]$Name, [int]$Depth = 6) {
    $cursor = $Process
    for ($i = 0; $i -lt $Depth -and $cursor; $i++) {
        $up = Get-ParentProcess $Snapshot $cursor
        if (-not $up) { return $null }
        if ($up.Name -eq $Name) { return $up }
        $cursor = $up
    }
    return $null
}

# Держатель замка агента по снимку: лаунчер из instance.json, если замок занят, номер жив и время запуска —
# то самое. Нет или не сверить — $null. Изнутри самого держателя замок виден свободным.
function Get-AgentHolderProcess($Snapshot, [string]$StateDir) {
    if (-not (Test-Path -LiteralPath (Get-AgentInstanceHolderFile $StateDir)) -or -not (Test-AgentInstanceLockHeld $StateDir)) { return $null }
    $saved = Read-AgentInstanceHolder $StateDir
    if (-not $saved -or -not $saved.pid -or -not $saved.started) { return $null }
    $process = $Snapshot[[int]$saved.pid]
    if (-not $process -or $process.Name -notin @('powershell.exe', 'pwsh.exe')) { return $null }
    $created = Get-ProcessCreation $process
    if (-not $created) { return $null }
    try { $started = $(if ($saved.started -is [datetime]) { $saved.started } else { [DateTimeOffset]::Parse([string]$saved.started, [Globalization.CultureInfo]::InvariantCulture).UtcDateTime }) }
    catch { return $null }
    if ([Math]::Abs(($created.ToUniversalTime() - $started.ToUniversalTime()).TotalSeconds) -gt 1) { return $null }
    return $process
}

# Дети держателя замка, по номерам. По строке не узнаётся лаунчер, поданный иначе, чем это делает панель
# (powershell -Command, из уже открытого окна, относительным путём), а родство по времени рвёт
# перевод часов назад между запуском лаунчера и агента. Зовут, только когда иначе не нашлось никого:
# ребёнок с верным временем находится раньше, а чужой с освободившимся номером родителя — нет.
function Get-HeldAgentProcesses($Snapshot, [string]$StateDir) {
    $holder = Get-AgentHolderProcess $Snapshot $StateDir
    if (-not $holder) { return @() }
    return @($Snapshot.Values | Where-Object { [int]$_.ParentProcessId -eq [int]$holder.ProcessId } | Sort-Object ProcessId)
}

# Поиск процессов агентов. То же у службы Node — console-core\agent-search.mjs; один вход у обеих
# сторон — tests\fixtures\supervisor-parity\agent-search.json.

# Мост (Codex или секретаря): node.exe bridge.mjs.
function Test-BridgeProcess($Process) {
    if (-not $Process -or $Process.Name -ne 'node.exe') { return $false }
    $launch = Get-LaunchedScript $Process.CommandLine 'node'
    return [bool]($launch -and (Split-Path $launch.Script -Leaf) -eq 'bridge.mjs')
}

# Мост секретаря с этим каталогом: node.exe bridge.mjs <каталог>.
function Test-SecretaryBridge($Process, [string]$AgentDir) {
    if (-not (Test-BridgeProcess $Process)) { return $false }
    if ((Get-LaunchedScript $Process.CommandLine 'node').Rest -notmatch '^\s+("[^"]*"|[^\s"]+)(?=\s|$)') { return $false }
    return (Test-SamePath $Matches[1].Trim('"') $AgentDir)
}

# ВСЕ живые мосты этого каталога, по номерам. Больше одного — дубль: они делят токен и
# не получают сообщений (так и было 31.10.2026: копия старой панели и новой).
function Find-SecretaryBridgeProcesses($Snapshot, [string]$AgentDir) {
    $copies = @($Snapshot.Values | Where-Object { Test-SecretaryBridge $_ $AgentDir } | Sort-Object ProcessId)
    if ($copies.Count -gt 0) { return $copies }
    return @(Get-HeldAgentProcesses $Snapshot $AgentDir | Where-Object { Test-BridgeProcess $_ })
}

# Служба секретаря. Номер в bridge.pid — либо сам node (новый лаунчер), либо окно powershell
# лаунчера, под которым он живёт (лаунчеры до 31.10.2026 писали СВОЙ номер — из-за этого и дубль).
function Find-SecretaryBridgeProcess($Snapshot, [string]$AgentDir) {
    $copies = @(Find-SecretaryBridgeProcesses $Snapshot $AgentDir)
    $fromFile = Get-PidFileProcess $Snapshot (Join-Path $AgentDir 'bridge.pid') @('node.exe', 'powershell.exe', 'pwsh.exe')
    if ($fromFile) {
        $id = [int]$fromFile.ProcessId
        foreach ($copy in $copies) { if ([int]$copy.ProcessId -eq $id) { return $copy } }
        foreach ($copy in $copies) { if ([int]$copy.ParentProcessId -eq $id -and (Get-ParentProcess $Snapshot $copy)) { return $copy } }
    }
    return $copies[0]
}

# Командная строка общего лаунчера Codex для этого id: «…agents\codex\launch.ps1
# -AgentId <id>». Id сверяется целиком: префикс чужого id (telegram-x против
# telegram-x-seo) — не совпадение.
function Test-CodexLauncherCommandLine([string]$CommandLine, [string]$AgentId) {
    if (-not $AgentId) { return $false }
    $launch = Get-LaunchedScript $CommandLine 'powershell'
    return [bool]($launch -and ('\' + $launch.Script) -like '*\agents\codex\launch.ps1' -and (Get-LauncherParameter $launch '-AgentId') -eq $AgentId)
}

# Мост Codex: node.exe bridge.mjs, записавший state\bridge.pid, или запущенный
# лаунчером, чья командная строка называет агента: старой схемы — каталогом
# (-AgentDir <каталог>), реестра — id (agents\codex\launch.ps1 -AgentId <id>;
# id = имя каталога состояния).
function Find-CodexBridgeProcess($Snapshot, [string]$AgentDir) {
    $fromFile = Get-PidFileProcess $Snapshot (Join-Path $AgentDir 'state\bridge.pid') @('node.exe')
    if ($fromFile -and (Test-BridgeProcess $fromFile)) { return $fromFile }
    $agentId = Split-Path $AgentDir -Leaf
    foreach ($node in @($Snapshot.Values | Where-Object { Test-BridgeProcess $_ } | Sort-Object ProcessId)) {
        $parent = Get-ParentProcess $Snapshot $node
        if (-not $parent) { continue }
        if (Test-SamePath (Get-LauncherParameter (Get-LaunchedScript $parent.CommandLine 'powershell') '-AgentDir') $AgentDir) { return $node }
        if (Test-CodexLauncherCommandLine ([string]$parent.CommandLine) $agentId) { return $node }
    }
    return @(Get-HeldAgentProcesses $Snapshot $AgentDir | Where-Object { Test-BridgeProcess $_ })[0]
}

# Лаунчер у всех агентов Claude один, поэтому сессия узнаётся по паре «лаунчер +
# -AgentId <id>». id сравнивается целым словом: иначе telegram-x совпал бы с
# telegram-x-seo, и панель приписала бы одному агенту сессию другого.
$script:claudeAgentLauncher = Join-Path $script:agentJobRepo 'agents\claude\launch.ps1'
function Test-ClaudeLauncherCommandLine([string]$CommandLine, [string]$AgentId, [string[]]$LegacyLaunchers, [string]$Launcher = $script:claudeAgentLauncher) {
    $launch = Get-LaunchedScript $CommandLine 'powershell'
    if (-not $launch) { return $false }
    if ((Test-SamePath $launch.Script $Launcher) -and (Get-LauncherParameter $launch '-AgentId') -eq $AgentId) { return $true }
    foreach ($legacy in $LegacyLaunchers) { if (Test-SamePath $launch.Script $legacy) { return $true } }
    return $false
}

# Прежние лаунчеры агента Claude (по файлу на бота — в репозитории или, ещё раньше, в каталоге
# состояния). Поднятые ими сессии продолжают жить после переезда на реестр: без этих вариантов
# панель сочла бы их закрытыми и подняла бы вторую копию поверх живой — два потребителя одного токена.
function Get-ClaudeLegacyLaunchers([string]$RepoRoot, [string]$StateDir) {
    return @((Join-Path $RepoRoot ('agents\claude\{0}\launch.ps1' -f (Split-Path $StateDir -Leaf))), (Join-Path $StateDir 'launch.ps1'))
}

# Сессия Claude: плагин, чей номер в bot.pid этого каталога, и его claude.exe;
# либо claude.exe под окном лаунчера с этим агентом (MatchLauncher — проверка
# командной строки окна, её знает панель/лаунчер). Плагин без живого claude.exe
# над ним — сирота: он держит токен, но агента за ним нет.
function Find-ClaudeAgentProcess($Snapshot, [string]$StateDir, [scriptblock]$MatchLauncher = $null) {
    $plugin = Get-PidFileProcess $Snapshot (Join-Path $StateDir 'bot.pid') @('bun.exe')
    if ($plugin) {
        $session = Get-AncestorProcess $Snapshot $plugin 'claude.exe'
        if ($session) { return [pscustomobject]@{ Process = $session; Orphan = $null; Reason = 'bot.pid' } }
    }
    if ($MatchLauncher) {
        foreach ($process in @($Snapshot.Values | Where-Object { $_.Name -eq 'claude.exe' } | Sort-Object ProcessId)) {
            $window = Get-ParentProcess $Snapshot $process
            if ($window -and $window.CommandLine -and (& $MatchLauncher $window.CommandLine)) {
                return [pscustomobject]@{ Process = $process; Orphan = $null; Reason = 'launcher' }
            }
        }
    }
    if ($plugin -and [string]$plugin.CommandLine -like '*server.ts*') { return [pscustomobject]@{ Process = $null; Orphan = $plugin; Reason = 'orphan' } }
    return $null
}

function Get-AgentProcessSnapshotTable {
    $byId = @{}
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | ForEach-Object { $byId[[int]$_.ProcessId] = $_ }
    return $byId
}

# Пауза лаунчера после отказа или падения, чтобы человек прочитал причину в окне.
#
# Enter ждём только в окне, где его есть кому нажать. В консоли внутри Liver (держатель
# console-host задаёт AGENT_CONSOLE_HOSTED=1) окно видно не всегда, и консоль, ждущая Enter,
# для панели — живой агент: следующий запуск отказал бы «уже работает». Там — короткая
# пауза и выход. Замок экземпляра к паузе должен быть уже снят (вызывающий).
function Wait-LauncherExit {
    if ($env:AGENT_CONSOLE_HOSTED -eq '1') { Start-Sleep -Seconds 8; return }
    Write-Host (Get-PanelText 'ps.launcher.enter_to_close') -ForegroundColor DarkGray
    try { [void][Console]::ReadLine() } catch { }
}
