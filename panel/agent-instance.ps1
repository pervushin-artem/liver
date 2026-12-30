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
# доживает секунды, и мгновенный отказ оставил бы агента лежать.
function Get-AgentInstanceWaitSeconds {
    # Переменная — только для проверок: им незачем ждать 20 секунд отказа.
    if ($env:AGENT_CONSOLE_INSTANCE_WAIT_SECONDS -match '^\d+$') { return [int]$env:AGENT_CONSOLE_INSTANCE_WAIT_SECONDS }
    return 20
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
                Holder = (Read-AgentInstanceHolder $StateDir)
            }
        }
        $held += $mutex
    }
    if (Test-Path -LiteralPath $StateDir) {
        $self = Get-Process -Id $PID
        $info = [ordered]@{ pid = $PID; started = $self.StartTime.ToString('o'); launcher = [string]$MyInvocation.PSCommandPath }
        try { [IO.File]::WriteAllText((Get-AgentInstanceHolderFile $StateDir), (ConvertTo-Json -InputObject $info -Compress), (New-Object Text.UTF8Encoding $false)) } catch { }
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

# --- Копии, поднятые без замка ------------------------------------------------
#
# Снимок — хэш-таблица ProcessId -> объект Win32_Process (Name, ProcessId,
# ParentProcessId, CommandLine, CreationDate). Функции чистые: тесты подают
# поддельный снимок.

function Test-CommandLineHasPath([string]$CommandLine, [string]$Path) {
    if (-not $CommandLine -or -not $Path) { return $false }
    $line = $CommandLine.ToLowerInvariant().Replace('/', '\')
    $key = (Get-AgentInstancePathKey $Path).Replace('/', '\')
    $index = $line.IndexOf($key)
    while ($index -ge 0) {
        # Путь целиком, а не префиксом: …\sec не должен совпасть с …\sec-2.
        $after = $index + $key.Length
        if ($after -ge $line.Length -or $line[$after] -in @('"', ' ', '\', "'")) { return $true }
        $index = $line.IndexOf($key, $index + 1)
    }
    return $false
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

function Get-AncestorProcess($Snapshot, $Process, [string]$Name, [int]$Depth = 6) {
    $cursor = $Process
    for ($i = 0; $i -lt $Depth -and $cursor; $i++) {
        $up = $Snapshot[[int]$cursor.ParentProcessId]
        if (-not $up) { return $null }
        if ($up.Name -eq $Name) { return $up }
        $cursor = $up
    }
    return $null
}

# Служба секретаря: node.exe bridge.mjs <каталог>. Номер в bridge.pid —
# либо сам node (новый лаунчер), либо окно powershell лаунчера, под которым он
# живёт (лаунчеры до 31.10.2026 писали СВОЙ номер — из-за этого и дубль).
function Find-SecretaryBridgeProcess($Snapshot, [string]$AgentDir) {
    $isBridge = { param($p) $p -and $p.Name -eq 'node.exe' -and $p.CommandLine -like '*bridge.mjs*' -and (Test-CommandLineHasPath $p.CommandLine $AgentDir) }
    $fromFile = Get-PidFileProcess $Snapshot (Join-Path $AgentDir 'bridge.pid') @('node.exe', 'powershell.exe', 'pwsh.exe')
    if ($fromFile) {
        if (& $isBridge $fromFile) { return $fromFile }
        $child = @($Snapshot.Values | Where-Object { [int]$_.ParentProcessId -eq [int]$fromFile.ProcessId -and (& $isBridge $_) })[0]
        if ($child) { return $child }
    }
    return @($Snapshot.Values | Where-Object { & $isBridge $_ } | Sort-Object ProcessId)[0]
}

# ВСЕ живые мосты этого каталога. Больше одного — дубль: они делят токен и
# не получают сообщений (так и было 31.10.2026: копия старой панели и новой).
function Find-SecretaryBridgeProcesses($Snapshot, [string]$AgentDir) {
    return @($Snapshot.Values | Where-Object {
        $_.Name -eq 'node.exe' -and $_.CommandLine -like '*bridge.mjs*' -and (Test-CommandLineHasPath $_.CommandLine $AgentDir)
    } | Sort-Object ProcessId)
}

# Командная строка общего лаунчера Codex для этого id: «…agents\codex\launch.ps1
# -AgentId <id>». Id сверяется целиком: префикс чужого id (telegram-x против
# telegram-x-seo) — не совпадение.
function Test-CodexLauncherCommandLine([string]$CommandLine, [string]$AgentId) {
    if (-not $CommandLine -or -not $AgentId) { return $false }
    if ($CommandLine -notmatch '(?i)agents[\\/]codex[\\/]launch\.ps1') { return $false }
    return ($CommandLine -match ('(?i)-AgentId\s+"?{0}"?(\s|$)' -f [regex]::Escape($AgentId)))
}

# Мост Codex: node.exe bridge.mjs, записавший state\bridge.pid, или запущенный
# лаунчером, чья командная строка называет агента: старой схемы — каталогом
# (-AgentDir <каталог>), реестра — id (agents\codex\launch.ps1 -AgentId <id>;
# id = имя каталога состояния).
function Find-CodexBridgeProcess($Snapshot, [string]$AgentDir) {
    $isBridge = { param($p) $p -and $p.Name -eq 'node.exe' -and $p.CommandLine -like '*bridge.mjs*' }
    $fromFile = Get-PidFileProcess $Snapshot (Join-Path $AgentDir 'state\bridge.pid') @('node.exe')
    if ($fromFile -and (& $isBridge $fromFile)) { return $fromFile }
    $agentId = Split-Path $AgentDir -Leaf
    foreach ($node in @($Snapshot.Values | Where-Object { & $isBridge $_ })) {
        $parent = $Snapshot[[int]$node.ParentProcessId]
        if (-not $parent) { continue }
        if (Test-CommandLineHasPath $parent.CommandLine $AgentDir) { return $node }
        if (Test-CodexLauncherCommandLine ([string]$parent.CommandLine) $agentId) { return $node }
    }
    return $null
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
        foreach ($process in @($Snapshot.Values | Where-Object { $_.Name -eq 'claude.exe' })) {
            $window = $Snapshot[[int]$process.ParentProcessId]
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
