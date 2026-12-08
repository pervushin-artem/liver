# Вердикт CLI «этому MCP-серверу нужна авторизация» лежит в ОДНОМ глобальном
# файле ~/.claude/mcp-needs-auth-cache.json и не привязан ни к каталогу
# состояния агента, ни к проекту. Достаточно один раз запустить Claude Code без
# TELEGRAM_STATE_DIR (сессия в VSCode, соседний проект), чтобы плагин честно
# упал с «TELEGRAM_BOT_TOKEN required», получил вето — и после этого НЕ
# запускался НИ У КОГО, включая агентов с валидными токенами.
#
# Симптом в панели: «без канала» сразу у всех, при живом кэше плагина и целых
# .env. Разобрано исполнением 2026-08-21: агенты, поднятые в 11:14, канал
# имели; поднятые в 11:26 — уже нет, потому что в 11:16 стартовала бестокенная
# сессия и записала вето. Процесса bun при этом нет ни одного: CLI даже не
# пытается стартовать сервер, по которому висит вердикт.
#
# Вето — это КЭШ, а не настройка, и снимается штатно: перед каждым запуском
# агентов. Чинить сам плагин или раздавать токен дефолтному каталогу нельзя —
# дефолтный каталог намеренно пуст, чтобы чужая сессия не отобрала бот.

function Clear-ChannelPluginAuthVeto {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$CachePath,
        [string]$KeyPrefix = 'plugin:telegram'
    )

    if (-not (Test-Path -LiteralPath $CachePath)) {
        return [pscustomobject]@{ Status = 'absent'; Removed = @(); Error = $null }
    }

    try { $raw = Get-Content -LiteralPath $CachePath -Raw -Encoding UTF8 }
    catch { return [pscustomobject]@{ Status = 'failed'; Removed = @(); Error = $_.Exception.Message } }

    $parsed = $null
    if ($null -ne $raw -and $raw.Trim() -ne '') {
        try { $parsed = $raw | ConvertFrom-Json } catch { $parsed = $null }
    }

    # Нечитаемый кэш блокирует плагин так же надёжно, как вето, и почина по
    # ключам не допускает. Файл одноразовый — CLI создаст его заново.
    $isMap = ($null -ne $parsed) -and ($parsed -isnot [string]) -and ($parsed -isnot [ValueType]) -and ($parsed -isnot [Array])
    if (-not $isMap) {
        try {
            Remove-Item -LiteralPath $CachePath -Force -ErrorAction Stop
            return [pscustomobject]@{ Status = 'reset'; Removed = @(); Error = $null }
        }
        catch { return [pscustomobject]@{ Status = 'failed'; Removed = @(); Error = $_.Exception.Message } }
    }

    $removed = @()
    $kept = [ordered]@{}
    foreach ($property in $parsed.PSObject.Properties) {
        if ($property.Name.StartsWith($KeyPrefix, [StringComparison]::OrdinalIgnoreCase)) {
            $removed += $property.Name
            continue
        }
        $kept[$property.Name] = $property.Value
    }

    if ($removed.Count -eq 0) {
        return [pscustomobject]@{ Status = 'clean'; Removed = @(); Error = $null }
    }

    try {
        if ($kept.Count -eq 0) {
            Remove-Item -LiteralPath $CachePath -Force -ErrorAction Stop
        }
        else {
            # Без BOM: файл читает CLI как JSON, а не PowerShell как скрипт.
            $json = ([pscustomobject]$kept | ConvertTo-Json -Depth 10 -Compress)
            [IO.File]::WriteAllText($CachePath, $json, (New-Object Text.UTF8Encoding $false))
        }
    }
    catch { return [pscustomobject]@{ Status = 'failed'; Removed = @(); Error = $_.Exception.Message } }

    return [pscustomobject]@{ Status = 'cleared'; Removed = @($removed); Error = $null }
}
