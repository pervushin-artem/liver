# Чужие переменные окружения — не лаунчерам (docs/БЕЗОПАСНОСТЬ.md, «Чужие переменные окружения»).
# Список — console-core\agent-env.json, его же читает console-core\platform\agent-env.mjs. Файл не
# прочитался — исключение: агент без очистки мог бы заговорить в боте другого агента.
$script:agentEnvFile = Join-Path (Split-Path $PSScriptRoot -Parent) 'console-core\agent-env.json'
$script:agentEnvRules = $null

# Имена из $Names, которые подходят под группы списка (agent, starter, session).
function Get-ForeignEnvNames([string[]]$Names, [string[]]$Groups) {
    if (-not $script:agentEnvRules) { $script:agentEnvRules = [IO.File]::ReadAllText($script:agentEnvFile, [Text.Encoding]::UTF8) | ConvertFrom-Json }
    $rules = $script:agentEnvRules
    $patterns = @($Groups | ForEach-Object { $rules.$_ })
    if ($patterns.Count -eq 0) { throw "agent-env.json: $($Groups -join ', ')" }
    foreach ($name in $Names) {
        if ($rules.keep -contains $name) { continue }
        foreach ($pattern in $patterns) { if ($name -like $pattern) { $name; break } }
    }
}

# Лаунчер — первым делом: окно Windows Terminal, открытое раньше, и человек, запустивший лаунчер из
# сессии агента, отдают ему чужое. То, что ставит держатель консоли (starter), остаётся.
function Clear-ForeignAgentEnv {
    foreach ($name in @(Get-ForeignEnvNames @([Environment]::GetEnvironmentVariables().Keys) @('agent'))) {
        [Environment]::SetEnvironmentVariable($name, $null)
    }
}
