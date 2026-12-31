# Остановка агентов одним вызовом (Stop-AgentTrees и Stop-AgentRowsBounded в panel/agent-quit.ps1) и агент,
# запущенный мимо панели, — на настоящих процессах, которые тест запустил сам:
#   - настоящий agents\claude\launch.ps1 с замком и заданием, поданный через -Command, и сирота, которая
#     держит его stderr: агент виден, остановлен, лаунчер вышел, замок свободен, убранное записано;
#   - замок занят, а процесса агента нет — «запущен вручную»: «остановить всех» его не пропускает, в его
#     консоль не печатают;
#   - лаунчер самой панели завис на уборке (сирота на просьбу не отвечает): не «вручную»; «перезапустить»,
#     сообщение и таймер поднимают агента, прежний лаунчер снят;
#   - процесс, рождённый между снимком и снятием, снят тоже — и через node, и без него;
#   - программа с окном, чья запускалка вышла, получает просьбу закрыться и закрывается сама;
#   - node завис или его нет, задания недоступны: пульс идёт, снимает запасной путь, причина — в журнале
#     один раз; службы панели и сам вызывающий живы;
#   - 20 агентов: время прежнего пути, нового и запасного.
# Заглушки — одна маленькая программа C# под разными именами: 20 окон PowerShell заняли бы минуту.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
$repoRoot = Split-Path $PSScriptRoot -Parent
$launchAllText = [IO.File]::ReadAllText((Join-Path $repoRoot 'panel\launch-all.ps1'), [Text.Encoding]::UTF8)
foreach ($module in @([regex]::Matches($launchAllText, '(?m)^\. \(Join-Path \$PSScriptRoot ''([\w-]+\.ps1)''\)') | ForEach-Object { $_.Groups[1].Value } | Where-Object { $_ -notlike 'supervisor-*' })) { . (Join-Path $repoRoot "panel\$module") }
foreach ($fn in @((Get-SupervisorAst $repoRoot).FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false))) { . ([scriptblock]::Create($fn.Extent.Text)) }
Set-PanelLanguageOverride 'ru'

$failed = 0
$passed = 0
function Assert-True([string]$Name, [bool]$Condition, [string]$Details = '') {
    if ($Condition) { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}{1}" -f $Name, $(if ($Details) { ": $Details" } else { '' })) -ForegroundColor Red }
}
function Wait-Until([scriptblock]$Check, [int]$Seconds = 60) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) { if (& $Check) { return $true }; Start-Sleep -Milliseconds 100 }
    return [bool](& $Check)
}
function Test-Alive([int]$Id) { $p = Get-Process -Id $Id -ErrorAction SilentlyContinue; return [bool]($p -and -not $p.HasExited) }

# Состояние супервизора (launch-all.ps1).
$claudeLauncher = Join-Path $repoRoot 'agents\claude\launch.ps1'
$consoleHostStart = Join-Path $repoRoot 'console-host\start.mjs'
$claudeProjectsRoot = Join-Path $env:USERPROFILE '.claude\projects'
$wakeMaxAttempts = 3
$launchGraceSeconds = 120
$codexLauncher = Join-Path $repoRoot 'agents\codex\launch.ps1'
$codexLegacyLauncher = Join-Path $repoRoot 'agents\codex\launch-telegram-agent.ps1'
$script:lockHeldSince = @{}
$script:agentSeenAt = @{}
$Once = $true
foreach ($name in @('launchRequestedAt', 'channelLostAt', 'transcriptCache', 'activityCache', 'wakeState', 'accessBlocked', 'probeFailed', 'agentTokens', 'agentTokenMissAt', 'trustProbe', 'supervisorProblems')) { Set-Variable -Scope Script -Name $name -Value @{} }
$script:processSnapshotHoldUntil = [DateTime]::MinValue
$script:sleepEnabled = $false
$script:codexBots = @(); $script:secretaryBots = @()
$script:latestRows = @(); $script:lastPublishAt = [DateTime]::MinValue
$script:log = New-Object System.Collections.Generic.List[string]
function Write-SupervisorLog([string]$Text) { $script:log.Add($Text) }
$script:pulses = 0
function Send-SupervisorPulse { $script:pulses++ }
$pulse = { $script:pulses++ }

$saved = @{}
foreach ($name in @('AGENT_CONSOLE_HOME', 'AGENT_CONSOLE_CLAUDE_CHANNELS', 'AGENT_CONSOLE_CODEX_CHANNELS', 'AGENT_CONSOLE_SECRETARY_HOME', 'AGENT_CONSOLE_INSTANCE_WAIT_SECONDS', 'AGENT_CONSOLE_TELEGRAM_API', 'AGENT_CONSOLE_PLUGIN_HOME', 'PATH')) { $saved[$name] = [Environment]::GetEnvironmentVariable($name) }
$root = New-TestTempDir 'ac-stop-fleet'
$env:AGENT_CONSOLE_HOME = Join-Path $root 'home'
$env:AGENT_CONSOLE_CLAUDE_CHANNELS = Join-Path $root 'channels'
$env:AGENT_CONSOLE_CODEX_CHANNELS = Join-Path $root 'codex'
$env:AGENT_CONSOLE_SECRETARY_HOME = Join-Path $root 'secretary'
$codexRoot = $env:AGENT_CONSOLE_CODEX_CHANNELS
$env:AGENT_CONSOLE_INSTANCE_WAIT_SECONDS = '1'
$env:AGENT_CONSOLE_TELEGRAM_API = 'http://127.0.0.1:9'   # сообщения владельцу из теста никуда не уходят
$env:AGENT_CONSOLE_PLUGIN_HOME = Join-Path $root 'plugin-home'
$utf8 = New-Object Text.UTF8Encoding $false
$mine = New-Object System.Collections.Generic.List[int]   # всё, что запустил тест: снимается в конце
$reapScript = $script:agentReapScript

try {
    # --- заглушка -------------------------------------------------------------------------------
    $stubDir = Join-Path $root 'stub'
    New-Item -ItemType Directory -Force -Path $stubDir, (Join-Path $root 'panel') | Out-Null
    $service = Join-Path $root 'panel\launch-all.ps1'
    [IO.File]::WriteAllText($service, 'Start-Sleep -Seconds 300', $utf8)
    $source = [IO.File]::ReadAllText((Join-Path $repoRoot 'console-core\platform\agent-job-win.cs'), [Text.Encoding]::UTF8) + @'

public static class Stub {
  static readonly string Dir = System.AppDomain.CurrentDomain.BaseDirectory;
  static System.Diagnostics.Process Run(string file, string args) {
    return System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(file, args) { UseShellExecute = false });
  }
  static void Work() { Run("ping.exe", "-n 300 127.0.0.1"); }
  [System.STAThread]
  static void Main(string[] args) {
    string name = System.IO.Path.GetFileNameWithoutExtension(System.Diagnostics.Process.GetCurrentProcess().MainModule.FileName).ToLowerInvariant();
    if (name == "launcher") {
      LiverAgentJob.Enter();
      Run(Dir + "agent.exe", args.Length > 0 ? "\"" + string.Join("\" \"", args) + "\"" : "").WaitForExit();
      return;
    }
    if (name == "window") {
      var form = new System.Windows.Forms.Form { Text = "stub" };
      form.Shown += delegate { System.IO.File.WriteAllText(args[0] + ".ready", "x"); };
      form.FormClosing += delegate { System.IO.File.WriteAllText(args[0] + ".asked", "x"); };
      System.Windows.Forms.Application.Run(form);
      return;
    }
    Work();
    // Сирота: cmd выходит, ping остаётся и держит унаследованный stderr лаунчера.
    if (name == "claude") Run("cmd.exe", "/c start /b ping.exe -n 299 127.0.0.1");
    if (args.Length > 1 && args[0] == "window") Run("cmd.exe", "/c start \"\" \"" + Dir + "window.exe\" \"" + args[1] + "\"");
    if (args.Length > 1 && args[0] == "late") {
      while (!System.IO.File.Exists(args[1])) System.Threading.Thread.Sleep(20);
      System.IO.File.WriteAllText(args[1] + ".pid", Run("ping.exe", "-n 298 127.0.0.1").Id.ToString());
    }
    if (args.Length > 1 && args[0] == "service") Run("powershell.exe", "-NoProfile -ExecutionPolicy Bypass -File \"" + args[1] + "\"");
    System.Threading.Thread.Sleep(System.Threading.Timeout.Infinite);
  }
}
'@
    $exe = Join-Path $stubDir 'launcher.exe'
    Add-Type -TypeDefinition $source -OutputAssembly $exe -OutputType ConsoleApplication -ReferencedAssemblies 'System.Windows.Forms', 'System.Drawing'
    foreach ($name in @('agent', 'window', 'claude')) { Copy-Item -LiteralPath $exe -Destination (Join-Path $stubDir "$name.exe") }

    # Участники задания процесса; ещё не в задании — пусто (MembersOf отвечает $null).
    function Get-JobMembers([int]$Id) { foreach ($member in [LiverAgentJob]::MembersOf($Id)) { [int]$member } }
    # Лаунчеры-заглушки и их агенты: { Launcher; Root — процесс агента; All — все его процессы }.
    function Start-StubAgents([int]$Count, [string[]]$Arguments = @(), [int]$Processes = 2) {
        $launchers = @(1..$Count | ForEach-Object {
            $options = @{ FilePath = $exe; WindowStyle = 'Hidden'; PassThru = $true }
            if ($Arguments.Count) { $options.ArgumentList = @($Arguments | ForEach-Object { '"{0}"' -f $_ }) }
            Start-Process @options
        })
        foreach ($launcher in $launchers) { $mine.Add($launcher.Id) }
        $found = @{}
        [void](Wait-Until {
            $byId = (Get-ProcessSnapshotWithoutWmi).ById
            foreach ($launcher in @($launchers | Where-Object { -not $found[$_.Id] })) {
                $members = @(Get-JobMembers $launcher.Id | Where-Object { $_ -ne $launcher.Id -and $byId[$_] -and $byId[$_].Name -notin @('conhost.exe', 'cmd.exe') })
                $agent = @($members | Where-Object { $byId[$_].Name -eq 'agent.exe' })[0]
                if ($agent -and $members.Count -ge $Processes) { $found[$launcher.Id] = [pscustomobject]@{ Launcher = $launcher; Root = [int]$agent; All = $members; ById = $byId } }
            }
            $found.Count -eq $launchers.Count
        })
        if ($found.Count -ne $launchers.Count) { throw "заглушки агентов не поднялись: $($found.Count) из $($launchers.Count)" }
        foreach ($agent in $found.Values) { foreach ($id in $agent.All) { $mine.Add([int]$id) } }
        return @($launchers | ForEach-Object { $found[$_.Id] })
    }
    function Get-Targets($Agents, [string]$Marker = '') { return @($Agents | ForEach-Object { [pscustomobject]@{ Root = $_.Root; Marker = $Marker } }) }
    function Test-AgentsGone($Agents, [int]$Seconds = 20) { return (Wait-Until { @($Agents | ForEach-Object { $_.All; $_.Launcher.Id } | Where-Object { Test-Alive $_ }).Count -eq 0 } $Seconds) }

    Write-Host 'Типы Windows недоступны (политика, нет компилятора):' -ForegroundColor Cyan
    $script:compiled = 0
    function Add-Type { $script:compiled++; throw 'запрещено политикой' }
    $errors = @(1..3 | ForEach-Object { try { Import-NativeType 'LiverNoSuchType' 'agent-job-win.cs' } catch { $_.Exception.Message } })
    Remove-Item Function:\Add-Type
    Assert-True 'отказ помнится: собирали один раз, причина — у каждого вызова' ($script:compiled -eq 1 -and $errors.Count -eq 3 -and @($errors | Where-Object { $_ -match 'политикой' }).Count -eq 3) ("{0}: {1}" -f $script:compiled, ($errors -join ' | '))
    Import-AgentJobTypes

    # --- настоящий лаунчер ----------------------------------------------------------------------
    Write-Host 'Настоящий agents\claude\launch.ps1, поданный через -Command:' -ForegroundColor Cyan
    $work = Join-Path $root 'work'
    $stateDir = Join-Path $env:AGENT_CONSOLE_CLAUDE_CHANNELS 'bot'
    New-Item -ItemType Directory -Force -Path $work, $stateDir, (Join-Path $env:AGENT_CONSOLE_HOME 'agents\bot') | Out-Null
    $registry = [ordered]@{ version = 1; projects = @([ordered]@{ id = 'p'; name = 'P'; workDir = $work }); agents = @([ordered]@{ id = 'bot'; project = 'p'; purpose = 'Бот'; defaultModel = 'claude-opus-5-5' }) }
    Write-Utf8NoBomAtomic (Get-AgentConsoleConfigPath) (ConvertTo-Json -InputObject $registry -Depth 6)
    [IO.File]::WriteAllText((Join-Path $env:AGENT_CONSOLE_HOME 'agents\bot\prompt.md'), "Роль.`n", $utf8)
    [IO.File]::WriteAllText((Join-Path $stateDir '.env'), "TELEGRAM_BOT_TOKEN=123456789:STOPTOKENxxxxxxxxxxxxxxxxxxxxxxxxxxxx`n", $utf8)
    [IO.File]::WriteAllText((Join-Path $stateDir 'access.json'), '{"dmPolicy":"allowlist","allowFrom":["1001"],"groups":{}}', $utf8)
    $env:PATH = "$stubDir;$($saved['PATH'])"
    $script:agentConfig = Read-AgentConsoleConfig
    $script:claudeBots = @(Get-ClaudeBotsFromConfig $script:agentConfig)
    function Get-BotRow { $script:processSnapshot = $null; return @(Get-AgentStatusRows)[0] }

    $command = "& '{0}' -AgentId bot" -f $claudeLauncher.Replace("'", "''")
    $launcher = Start-Process -FilePath powershell.exe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ('"{0}"' -f $command)) -WindowStyle Hidden -PassThru
    $mine.Add($launcher.Id)
    Import-AgentJobTypes
    $members = @()
    $up = Wait-Until {
        $script:byId = (Get-ProcessSnapshotWithoutWmi).ById
        $script:members = @(Get-JobMembers $launcher.Id | Where-Object { $script:byId[$_] })
        @($script:members | Where-Object { $script:byId[$_].Name -eq 'claude.exe' }).Count -eq 1 -and @($script:members | Where-Object { $script:byId[$_].Name -eq 'PING.EXE' }).Count -eq 2 -and
            @($script:members | Where-Object { $script:byId[$_].Name -eq 'cmd.exe' }).Count -eq 0
    } 90
    foreach ($id in $script:members) { $mine.Add([int]$id) }
    Assert-True 'лаунчер поднял агента, под ним — работа и сирота' $up (@($script:members | ForEach-Object { $script:byId[$_].Name }) -join ', ')
    $claude = [int]@($script:members | Where-Object { $script:byId[$_].Name -eq 'claude.exe' })[0]
    Assert-True 'замок держит лаунчер' (Test-AgentInstanceLockHeld $stateDir)
    $row = Get-BotRow
    Assert-True 'агент виден, хотя лаунчер подан через -Command' ((Test-RowAlive $row) -and $row.ProcessId -eq $claude) ("{0} {1}, ждали {2}" -f $row.StateCode, $row.ProcessId, $claude)
    Assert-True 'и не «закрыт»' ($row.StateCode -notin @('closed', 'sleeping', 'manual')) $row.StateCode
    $result = Stop-AgentRowsBounded @($row) -GraceSeconds 1
    Assert-True 'остановлен' (@($result.Stopped).Count -eq 1 -and @($result.Failed).Count -eq 0) ($result | ConvertTo-Json -Compress -Depth 4)
    Assert-True 'сняты и работа, и сирота, державшая stderr лаунчера' (Wait-Until { @($script:members | Where-Object { $_ -ne $launcher.Id -and (Test-Alive $_) }).Count -eq 0 } 5)
    Assert-True 'лаунчер вышел сам, замок свободен' ($launcher.WaitForExit(15000) -and -not (Test-AgentInstanceLockHeld $stateDir))
    $reapedFile = Join-Path $env:AGENT_CONSOLE_HOME 'runtime\reaped\bot.json'
    $reaped = $(if (Test-Path -LiteralPath $reapedFile) { [IO.File]::ReadAllText($reapedFile, [Text.Encoding]::UTF8) } else { '' })
    Assert-True 'оборванная сирота — в записи для сообщения после паузы' ($reaped -match '-n 299') $reaped
    Assert-True 'снято по заданию, без жалоб в журнал' ($script:log.Count -eq 0) ($script:log -join ' | ')

    # --- замок без процесса ----------------------------------------------------------------------
    Write-Host 'Замок занят, а процесса агента не видно:' -ForegroundColor Cyan
    function Start-Holder {
        $ready = Join-Path $root ('ready-' + [guid]::NewGuid().ToString('N'))
        $body = ". '{0}'; `$lock = Enter-AgentInstanceLock '{1}' '' 5; [IO.File]::WriteAllText('{2}', [string]`$lock.Acquired); Start-Sleep -Seconds 300" -f (Join-Path $repoRoot 'panel\agent-instance.ps1'), $stateDir, $ready
        $holder = Start-Process -FilePath powershell.exe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ('"{0}"' -f $body)) -WindowStyle Hidden -PassThru
        $mine.Add($holder.Id)
        if (-not (Wait-Until { (Test-Path -LiteralPath $ready) -and [IO.File]::ReadAllText($ready) -eq 'True' } 30)) { throw 'держатель замка не поднялся' }
        return $holder
    }
    $holder = Start-Holder
    $row = Get-BotRow
    Assert-True 'только что: ещё не «вручную», но уже не остановлен' ($row.StateCode -ne 'manual' -and $row.LockHeld -and (Test-RowOccupied $row)) $row.StateCode
    $script:lockHeldSince[$stateDir] = (Get-Date).AddMinutes(-1)
    $row = Get-BotRow
    Assert-True 'держат давно, и держит не панель — «запущен вручную»; лаунчер — не процесс агента' ($row.StateCode -eq 'manual' -and $row.ProcessId -eq 0 -and $row.LockHolderId -eq $holder.Id -and -not $row.LockStuck -and (Test-RowAlive $row)) ("{0} {1} {2}" -f $row.StateCode, $row.ProcessId, $row.LockHolderId)
    Assert-True 'подпись — из каталога, действие — «Остановить»' ($row.Статус -eq (Get-AgentStateLabel 'manual') -and $row.Действие -eq (Get-RowActionText $true $true)) ("{0} {1}" -f $row.Статус, $row.Действие)
    function Stop-PauseResumeOf([object[]]$Rows) { return @() }   # подъёма после паузы здесь нет
    $answer = Invoke-PanelActionSafely 'start' $row '' @($row)
    Assert-True 'второй не поднимается' (-not $answer.Ok) $answer.Message
    $script:typed = 0
    $realWake = ${function:Start-WakeProcess}
    function Start-WakeProcess { $script:typed++ }
    $answer = Invoke-PanelActionSafely 'wake' $row '' @($row)
    Set-Item Function:\Start-WakeProcess $realWake
    Assert-True '«разбудить» — отказ с причиной, в консоль лаунчера ничего не напечатано' (-not $answer.Ok -and $script:typed -eq 0 -and $answer.Message.Contains('вручную')) $answer.Message
    $answer = Invoke-PanelActionSafely 'stop-all' $null '' @($row)
    Assert-True '«остановить всех» снимает и его: лаунчер вышел, замок свободен' ($answer.Ok -and $holder.WaitForExit(5000) -and -not (Test-AgentInstanceLockHeld $stateDir)) $answer.Message
    $row = Get-BotRow
    Assert-True 'замок свободен — «закрыт», отсчёт снят' ($row.StateCode -eq 'closed' -and -not $script:lockHeldSince.ContainsKey($stateDir)) $row.StateCode

    $holder = Start-Holder
    Remove-Item -LiteralPath (Join-Path $stateDir 'instance.json') -Force   # кто держит — не узнать
    $script:lockHeldSince[$stateDir] = (Get-Date).AddMinutes(-1)
    $row = Get-BotRow
    Assert-True 'держатель неизвестен — всё равно «вручную»' ($row.StateCode -eq 'manual' -and $row.ProcessId -eq 0 -and (Test-RowAlive $row)) ("{0} {1}" -f $row.StateCode, $row.ProcessId)
    $answer = Invoke-PanelActionSafely 'stop-all' $null '' @($row)
    Assert-True '«остановить всех»: не остановлен, причина названа' (-not $answer.Ok -and $answer.Message.Contains((Get-PanelText 'ps.quit.locked')) -and -not $holder.HasExited) $answer.Message
    $answer = Invoke-PanelActionSafely 'stop' $row '' @($row)
    Assert-True '«остановить» — отказ с причиной' (-not $answer.Ok -and $answer.Message.Contains((Get-PanelText 'ps.quit.locked'))) $answer.Message
    Stop-Process -Id $holder.Id -Force; $holder.WaitForExit()

    # --- зависшая уборка лаунчера панели -----------------------------------------------------------
    # Лаунчер, запущенный как это делает панель (-File …\agents\<вид>\launch.ps1): агент вышел, а сирота в его
    # задании не даёт лаунчеру дойти до выхода.
    $owner = Get-AgentOwnerTable
    $savedOwner = @($owner.cleanupLimitMs, $owner.cleanupMarginMs)
    $owner.cleanupLimitMs = 2000; $owner.cleanupMarginMs = 1000   # ждать настоящие 25 с тесту незачем
    foreach ($kind in @('claude', 'codex')) {
        New-Item -ItemType Directory -Force -Path (Join-Path $root "agents\$kind") | Out-Null
        $state = $(if ($kind -eq 'codex') { $env:AGENT_CONSOLE_CODEX_CHANNELS } else { $env:AGENT_CONSOLE_CLAUDE_CHANNELS })
        [IO.File]::WriteAllText((Join-Path $root "agents\$kind\launch.ps1"), (@"
param([string]`$AgentId, [string]`$Ready, [string]`$AgentExe)
. '$(Join-Path $repoRoot 'panel\agent-instance.ps1')'
`$lock = Enter-AgentInstanceLock (Join-Path '$state' `$AgentId) '' 1
Join-AgentJob `$lock `$AgentId
if (`$lock.Acquired) { cmd.exe /c 'start /b ping.exe -n 297 127.0.0.1 >nul' }
if (`$AgentExe) { [void](Start-Process cmd.exe -ArgumentList ('/c ""{0}""' -f `$AgentExe) -WindowStyle Hidden) }
[IO.File]::WriteAllText(`$Ready, [string]`$lock.Acquired)
Start-Sleep -Seconds 300
"@), (New-Object Text.UTF8Encoding $true))
    }
    function Start-PanelLauncher([string]$Kind, [string]$Id, [string]$AgentExe = '') {
        $ready = Join-Path $root ('ready-' + [guid]::NewGuid().ToString('N'))
        $launcherArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"{0}"' -f (Join-Path $root "agents\$Kind\launch.ps1")), '-AgentId', $Id, '-Ready', ('"{0}"' -f $ready))
        if ($AgentExe) { $launcherArgs += @('-AgentExe', ('"{0}"' -f $AgentExe)) }
        $process = Start-Process -FilePath powershell.exe -ArgumentList $launcherArgs -WindowStyle Hidden -PassThru
        $mine.Add($process.Id)
        if (-not (Wait-Until { (Test-Path -LiteralPath $ready) -and [IO.File]::ReadAllText($ready) } 30)) { throw 'лаунчер не поднялся' }
        $agent = 0
        if ($AgentExe) {
            [void](Wait-Until { $byId = (Get-ProcessSnapshotWithoutWmi).ById; $script:found = [int]@(Get-JobMembers $process.Id | Where-Object { $byId[$_] -and $byId[$_].Name -eq (Split-Path $AgentExe -Leaf) })[0]; $script:found -gt 0 } 30)
            $agent = $script:found
            if ($agent) { $mine.Add($agent) }
        }
        $byId = (Get-ProcessSnapshotWithoutWmi).ById
        $orphan = [int]@(Get-JobMembers $process.Id | Where-Object { $byId[$_] -and $byId[$_].Name -eq 'PING.EXE' })[0]
        if ($orphan) { $mine.Add($orphan) }
        return [pscustomobject]@{ Process = $process; Orphan = $orphan; Agent = $agent; Acquired = ([IO.File]::ReadAllText($ready) -eq 'True') }
    }
    # Вкладку вместо Terminal «открывает» тот же лаунчер: поднялся — значит, получил замок.
    $script:opened = $null
    function Start-AgentTabs([object[]]$Tabs) { $script:opened = Start-PanelLauncher $script:tabKind ([string]$Tabs[0].LauncherArguments[1]) }
    function Test-Replaced($Old) { return ($script:opened -and $script:opened.Acquired -and $Old.Orphan -and -not (Test-Alive $Old.Process.Id) -and -not (Test-Alive $Old.Orphan)) }
    function Remove-Opened { foreach ($id in @($script:opened.Process.Id, $script:opened.Orphan)) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }; $script:opened.Process.WaitForExit(); $script:opened = $null }

    Write-Host 'Codex: мост вышел, сирота не отвечает, лаунчер завис:' -ForegroundColor Cyan
    $registry.agents += [ordered]@{ id = 'cx'; engine = 'codex'; project = 'p'; purpose = 'Кодекс' }
    Write-Utf8NoBomAtomic (Get-AgentConsoleConfigPath) (ConvertTo-Json -InputObject $registry -Depth 6)
    $cxDir = Join-Path $env:AGENT_CONSOLE_CODEX_CHANNELS 'cx'
    New-Item -ItemType Directory -Force -Path $cxDir, (Join-Path $env:AGENT_CONSOLE_HOME 'agents\cx') | Out-Null
    [IO.File]::WriteAllText((Join-Path $env:AGENT_CONSOLE_HOME 'agents\cx\prompt.md'), "Роль.`n", $utf8)
    [IO.File]::WriteAllText((Join-Path $cxDir 'token.dpapi'), 'x', $utf8)   # без токена «Запустить» отказало бы раньше замка
    $script:claudeBots = @(); $script:codexBots = @(Get-CodexBotsFromConfig (Read-AgentConsoleConfig))
    foreach ($bot in $script:codexBots) { $bot.IsolationProblem = '' }   # Codex на машине проверок не установлен
    $script:tabKind = 'codex'
    $script:log.Clear(); $script:supervisorProblems = @{}; $script:lockHeldSince = @{}
    $old = Start-PanelLauncher 'codex' 'cx'
    $script:agentSeenAt[$cxDir] = Get-Date   # мост под ним работал и вышел
    $row = Get-BotRow
    Assert-True 'только что: уборка, а не зависание' ($row.LockHeld -and -not $row.LockStuck -and $row.LockHolderId -eq $old.Process.Id -and $row.ProcessId -eq 0) ($row | ConvertTo-Json -Compress -Depth 3)
    $script:pulses = 0
    $began = Get-Date
    $answer = Invoke-PanelActionSafely 'restart' $row '' @($row)
    Assert-True '«Перезапустить»: ждал предел уборки с пульсом' (((Get-Date) - $began).TotalSeconds -ge 3 -and $script:pulses -ge 5) ("{0:N1} с, пульсов {1}" -f ((Get-Date) - $began).TotalSeconds, $script:pulses)
    Assert-True 'агент поднялся: прежний лаунчер и сирота сняты, замок у нового' ($answer.Ok -and (Test-Replaced $old)) $answer.Message
    Assert-True 'просьбы моста не осталось: её прочёл бы новый' (-not (Test-Path -LiteralPath (Join-Path $cxDir 'state\stop.request')))
    Assert-True 'снятый лаунчер — в журнале' ($script:log.Count -eq 1 -and $script:log[0] -match 'завис на уборке') ($script:log -join ' | ')
    $row = Get-BotRow
    $script:lockHeldSince[$cxDir] = (Get-Date).AddMinutes(-1)
    $row = Get-BotRow
    Assert-True 'новый лаунчер ещё поднимает агента — не завис и не «вручную»' ($row.LockHeld -and -not $row.LockStuck -and $row.StateCode -ne 'manual') $row.StateCode
    foreach ($action in @('start', 'restart')) {
        $before = $script:opened
        $began = Get-Date
        $answer = Invoke-PanelActionSafely $action $row '' @($row)
        $took = ((Get-Date) - $began).TotalSeconds
        Assert-True "«$action», пока агент поднимается: сразу «уже запускается», лаунчер цел" (-not $answer.Ok -and $answer.Message.Contains('уже запускается') -and $took -lt 2 -and [object]::ReferenceEquals($before, $script:opened) -and (Test-Alive $before.Process.Id)) ("{0:N1} с: {1}" -f $took, $answer.Message)
    }
    Remove-Opened

    Write-Host 'Claude спит, а его лаунчер завис на уборке:' -ForegroundColor Cyan
    $script:codexBots = @(); $script:claudeBots = @(Get-ClaudeBotsFromConfig (Read-AgentConsoleConfig) | Where-Object { $_.Dir -eq 'bot' })
    $script:tabKind = 'claude'
    $script:sleepEnabled = $true
    function Get-StuckRow {
        $script:launchRequestedAt.Remove($stateDir)
        $script:lockHeldSince[$stateDir] = (Get-Date).AddMinutes(-1)
        $script:agentSeenAt[$stateDir] = Get-Date
        return (Get-BotRow)
    }
    $old = Start-PanelLauncher 'claude' 'bot'
    $row = Get-StuckRow
    Assert-True 'не «вручную»: спит, и замок назван зависшим' ($row.StateCode -eq 'sleeping' -and $row.LockStuck -and -not (Test-RowAlive $row) -and (Test-RowOccupied $row)) $row.StateCode
    $actions = New-SupervisorSleepActions
    $actions.StartProbe = { param($token) return 1 }
    $actions.PollProbe = { param($handle) return @{ Done = $true; Ok = $true; Count = 1; Error = '' } }
    $sleep = New-SleepState
    $null = Update-SleepState $sleep @($row) (Get-Date) (Get-SupervisorSleepConfig) $actions
    $notice = Update-SleepState $sleep @($row) (Get-Date).AddSeconds(1) (Get-SupervisorSleepConfig) $actions
    Assert-True 'сообщение будит: лаунчер снят, агент поднимается' ($notice -and (Test-Replaced $old)) $notice
    Remove-Opened

    $old = Start-PanelLauncher 'claude' 'bot'
    $row = Get-StuckRow
    $script:timerCalls = @()
    function Invoke-TimersCli([string[]]$Arguments, $InputObject = $null) {
        $script:timerCalls += $Arguments[0]
        if ($Arguments[0] -eq 'panel-sync') { return [pscustomobject]@{ startRequests = @([pscustomobject]@{ agent = 'bot' }); stale = @(); timers = @() } }
        return [pscustomobject]@{ ok = $true }
    }
    function Test-PauseHoldsAgent([string]$Key, [switch]$OrStarting) { return $false }
    $script:timerInputs = @{}
    $notice = Invoke-PanelTimersSync @($row)
    Assert-True 'таймер поднимает, а не снимает просьбу как «уже запущен»' ($notice -and (Test-Replaced $old) -and ($script:timerCalls -join ',') -eq 'panel-sync,clear-start') ("{0} {1}" -f $notice, ($script:timerCalls -join ','))
    Remove-Opened

    # Снимок WMI снят до агента, и новый не выходит: в нём лаунчер без агента, а агент под ним — через cmd — жив.
    $old = Start-PanelLauncher 'claude' 'bot' (Join-Path $stubDir 'claude.exe')
    $script:lastGoodProcesses = $null; $script:processSnapshot = $null
    $script:lastGoodProcesses = (Get-ProcessSnapshot).ById.Clone()
    foreach ($id in @($script:lastGoodProcesses.Keys | Where-Object { $script:lastGoodProcesses[$_].Name -eq 'claude.exe' })) { $script:lastGoodProcesses.Remove($id) }
    function Get-CimInstance { [CmdletBinding()] param([Parameter(ValueFromRemainingArguments)]$Rest) Write-Error 'WMI не отвечает' }
    $row = Get-StuckRow
    Assert-True 'по старому снимку лаунчер выглядит зависшим' $row.LockStuck $row.StateCode
    $freed = Stop-StuckLaunchers @($row) $pulse
    Assert-True 'агент под лаунчером жив — лаунчер цел, отсчёт заново' ($freed -eq 0 -and (Test-Alive $old.Process.Id) -and $old.Agent -and (Test-Alive $old.Agent) -and -not $row.LockStuck -and ((Get-Date) - $script:lockHeldSince[$stateDir]).TotalSeconds -lt 10)
    Remove-Item Function:\Get-CimInstance
    Stop-Process -Id $old.Agent -Force
    [void](Wait-Until { -not (Test-Alive $old.Agent) } 10)
    $wholeSnapshot = ${function:Get-ProcessSnapshotWithoutWmi}
    $row = Get-StuckRow
    function Get-ProcessSnapshotWithoutWmi { throw 'Toolhelp не ответил' }
    $freed = Stop-StuckLaunchers @($row) $pulse
    Set-Item Function:\Get-ProcessSnapshotWithoutWmi $wholeSnapshot
    Assert-True 'проверить нечем — не снимается никто, причина в журнале' ($freed -eq 0 -and (Test-Alive $old.Process.Id) -and ($script:log -join '|').Contains('Toolhelp не ответил'))
    $row = Get-StuckRow
    Assert-True 'цикл супервизора снимает зависшего сам, замок свободен' ((Stop-StuckLaunchers @($row) $pulse) -eq 1 -and -not (Test-Alive $old.Process.Id) -and -not (Test-Alive $old.Orphan) -and -not (Test-AgentInstanceLockHeld $stateDir))
    $row = Get-BotRow
    Assert-True 'дальше — обычный спящий' ($row.StateCode -eq 'sleeping' -and -not (Test-RowOccupied $row)) $row.StateCode
    $old = Start-PanelLauncher 'claude' 'bot'
    $row = Get-BotRow
    $script:agentSeenAt[$stateDir] = Get-Date
    $result = Stop-AgentRowsBounded @([pscustomobject]@{ Бот = 'bot'; Kind = 'claude'; Dir = $stateDir; ProcessId = 0; ProcessIds = @(); LockHolderId = 0; LockHeld = $false })
    Assert-True '«остановить»: лаунчер, не отпустивший замок за предел уборки, снят' (@($result.Stopped).Count -eq 1 -and -not (Test-Alive $old.Process.Id) -and -not (Test-Alive $old.Orphan)) ($result | ConvertTo-Json -Compress -Depth 4)
    $script:sleepEnabled = $false
    $owner.cleanupLimitMs, $owner.cleanupMarginMs = $savedOwner

    # --- процесс, рождённый между снимком и снятием ------------------------------------------------
    $realSnapshot = ${function:Get-ProcessSnapshotWithoutWmi}
    foreach ($way in @('node', 'без node')) {
        Write-Host "Процесс запущен после снимка ($way):" -ForegroundColor Cyan
        $file = Join-Path $root ('late-' + [guid]::NewGuid().ToString('N'))
        $agents = @(Start-StubAgents 1 @('late', $file))
        $script:snapshots = 0
        function Get-ProcessSnapshotWithoutWmi {
            $taken = & $realSnapshot
            if ($script:snapshots++ -eq 0) { [IO.File]::WriteAllText($file, 'x'); [void](Wait-Until { (Test-Path -LiteralPath "$file.pid") -and [IO.File]::ReadAllText("$file.pid") } 20) }
            return $taken
        }
        if ($way -ne 'node') { $script:agentReapScript = Join-Path $root 'no-such.mjs' }
        $failures = Stop-AgentTrees (Get-Targets $agents) $pulse
        $script:agentReapScript = $reapScript
        Set-Item Function:\Get-ProcessSnapshotWithoutWmi $realSnapshot
        $late = [int][IO.File]::ReadAllText("$file.pid")
        $mine.Add($late)
        Assert-True 'снят и он, и агент с работой' ($failures.Count -eq 0 -and $late -gt 0 -and (Wait-Until { -not (Test-Alive $late) } 5) -and (Test-AgentsGone $agents))
    }

    # --- окно владельца, открытое через вышедшую запускалку -----------------------------------------
    foreach ($way in @('node', 'снимок без node')) {
        Write-Host "Программа с окном, чья запускалка вышла ($way):" -ForegroundColor Cyan
        $file = Join-Path $root ('window-' + [guid]::NewGuid().ToString('N'))
        $agents = @(Start-StubAgents 1 @('window', $file) 3)
        if (-not (Wait-Until { Test-Path -LiteralPath "$file.ready" } 30)) { throw 'окно не открылось' }
        $window = @($agents[0].All | Where-Object { $agents[0].ById[$_].Name -eq 'window.exe' })[0]
        if ($way -eq 'node') { $failures = Stop-AgentTrees (Get-Targets $agents) $pulse }
        else { $failures = @{}; $snapshot = Get-ProcessSnapshotWithoutWmi; Stop-AgentGroupsHere @(New-AgentStopGroup $agents[0].Root '' $snapshot.ById) $snapshot.ById $pulse }
        Assert-True 'окну — просьба закрыться, и оно закрылось само' ((Test-Path -LiteralPath "$file.asked") -and $window -and -not (Test-Alive $window))
        Assert-True 'агент и его работа сняты, лаунчер вышел' ($failures.Count -eq 0 -and (Test-AgentsGone $agents))
    }

    # --- node завис, node нет ---------------------------------------------------------------------
    Write-Host 'node завис или его нет:' -ForegroundColor Cyan
    $hang = Join-Path $root 'hang.mjs'
    [IO.File]::WriteAllText($hang, 'setInterval(() => {}, 1000);', $utf8)
    $script:log.Clear(); $script:supervisorProblems = @{}
    $script:agentReapScript = $hang
    $savedLimit = $script:agentReapLimitSeconds
    $script:agentReapLimitSeconds = 2
    $agents = @(Start-StubAgents 2 @('service', $service) 3)
    $panels = @($agents | ForEach-Object { $agent = $_; $agent.All | Where-Object { $agent.ById[$_].Name -eq 'powershell.exe' } })
    $script:pulses = 0
    $began = Get-Date
    $failures = Stop-AgentTrees (Get-Targets $agents) $pulse
    $elapsed = ((Get-Date) - $began).TotalSeconds
    foreach ($agent in $agents) { $agent.All = @($agent.All | Where-Object { $panels -notcontains $_ }) }
    Assert-True 'зависший node снят по сроку, пульс шёл' ($elapsed -lt 12 -and $script:pulses -ge 10) ("{0:N1} с, пульсов {1}" -f $elapsed, $script:pulses)
    Assert-True 'агенты сняты запасным путём' ($failures.Count -eq 0 -and (Test-AgentsGone $agents))
    Assert-True 'службы панели, поднятые агентами, живы' ($panels.Count -eq 2 -and @($panels | Where-Object { -not (Test-Alive $_) }).Count -eq 0) ($panels -join ',')
    $script:agentReapScript = $reapScript
    $script:agentReapLimitSeconds = $savedLimit
    $env:PATH = "$env:SystemRoot\system32;$env:SystemRoot;$PSHOME"
    $agents = @(Start-StubAgents 1)
    $began = Get-Date
    $failures = Stop-AgentTrees (Get-Targets $agents) $pulse
    Assert-True 'node нет — агент снят сразу' ($failures.Count -eq 0 -and ((Get-Date) - $began).TotalSeconds -lt 8 -and (Test-AgentsGone $agents))
    Assert-True 'сбой node — в журнале один раз' ($script:log.Count -eq 1 -and $script:log[0] -match 'через node') ($script:log -join ' | ')
    $env:PATH = "$stubDir;$($saved['PATH'])"
    $snapshot = Get-ProcessSnapshotWithoutWmi
    Stop-AgentGroupsHere @([pscustomobject]@{ root = $PID; launcher = $PID; members = @($PID); jobs = ''; marker = '' }) $snapshot.ById
    Assert-True 'сам вызывающий не снимается никогда' (Test-Alive $PID)

    Write-Host 'Задания Windows недоступны:' -ForegroundColor Cyan
    $script:log.Clear(); $script:supervisorProblems = @{}
    $agents = @(Start-StubAgents 3)
    $realImport = ${function:Import-AgentJobTypes}
    function Import-AgentJobTypes { throw 'запрещено политикой' }
    $failures = Stop-AgentTrees (Get-Targets $agents) $pulse
    Set-Item Function:\Import-AgentJobTypes $realImport
    Assert-True 'агенты сняты деревом по снимку' ($failures.Count -eq 0 -and (Test-AgentsGone $agents))
    Assert-True 'причина — в журнале, одна на всех' ($script:log.Count -eq 1 -and $script:log[0] -match 'запрещено политикой') ($script:log -join ' | ')

    # --- 20 агентов -------------------------------------------------------------------------------
    Write-Host 'Остановка 20 агентов:' -ForegroundColor Cyan
    $script:log.Clear()
    # Как до этой версии: один снимок WMI, дерево каждого по нему, Stop-Process по одному.
    $before = {
        param($agents)
        $byId = @{}
        Get-CimInstance Win32_Process | ForEach-Object { $byId[[int]$_.ProcessId] = $_ }
        foreach ($agent in $agents) { foreach ($id in @(Get-ProcessTreeDescendants $byId $agent.Root) + @($agent.Root)) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue } }
    }
    $now = { param($agents) $null = Stop-AgentTrees (Get-Targets $agents) $pulse }
    $noNode = { param($agents) $script:agentReapScript = Join-Path $root 'no-such.mjs'; try { $null = Stop-AgentTrees (Get-Targets $agents) $pulse } finally { $script:agentReapScript = $reapScript } }
    foreach ($way in @(@{ Name = 'прежний путь (WMI и Stop-Process)'; Run = $before }, @{ Name = 'один вызов node'; Run = $now }, @{ Name = 'запасной путь после отказа node'; Run = $noNode })) {
        $agents = @(Start-StubAgents 20)
        $clock = [Diagnostics.Stopwatch]::StartNew()
        & $way.Run $agents
        $called = $clock.ElapsedMilliseconds
        $gone = Test-AgentsGone $agents
        Write-Host ("       {0}: вызов {1} мс, все процессы вышли через {2} мс" -f $way.Name, $called, $clock.ElapsedMilliseconds)
        Assert-True ("{0}: сняты все 20" -f $way.Name) $gone
    }
}
finally {
    $script:agentReapScript = $reapScript
    foreach ($id in $mine) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
    foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
    Start-Sleep -Milliseconds 300
    if (-not (Remove-TestTempDir $root)) { $script:failed++ }
}

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed)
if ($failed -gt 0) { exit 1 }
