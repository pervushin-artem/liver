# Разовый переезд со старой схемы (по launch.ps1 на бота + список $claudeBots в
# panel\launch-all.ps1) на реестр %USERPROFILE%\.agent-console\config.json.
#
# Источник — либо папка со старой версией репозитория (-LegacyRepo), либо
# коммит истории git (-GitRef): старые launcher'ы из репозитория удалены, но в
# истории остались, и переезд можно повторить в любой момент.
#
#   migrate-legacy-launchers.ps1 -LegacyRepo <папка> -OutHome <папка реестра>
#   migrate-legacy-launchers.ps1 -GitRef <коммит> [-Repo <репозиторий>] -OutHome <папка>
#
# Что получается: config.json с одним проектом (рабочая папка — из Set-Location
# старых launcher'ов) и всеми агентами списка, роль каждого — в
# agents\<id>\prompt.md. Каталоги состояния (%USERPROFILE%\.claude\channels\<id>)
# не трогаются вовсе: id агента = имя его прежнего каталога, поэтому токены,
# сессии и выбранные модели подхватываются как были.
param(
    [string]$LegacyRepo,
    [string]$GitRef,
    [string]$Repo = '',
    [Parameter(Mandatory = $true)][string]$OutHome,
    [string]$ProjectId = 'main',
    [string]$ProjectName = '',
    [string]$PanelTitle = 'Агенты',
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
# Сообщения человеку — на языке панели (Get-PanelText, ключи ps.migrate.* в
# locales/*/panel.json; i18n.ps1 подключает agent-config.ps1).
# $PSScriptRoot в значениях параметров Windows PowerShell 5.1 ещё пуст.
if (-not $Repo) { $Repo = Split-Path $PSScriptRoot -Parent }
. (Join-Path (Split-Path $PSScriptRoot -Parent) 'panel\agent-config.ps1')

$OutHome = [IO.Path]::GetFullPath($OutHome)
$configFile = Join-Path $OutHome 'config.json'
if ((Test-Path -LiteralPath $configFile) -and -not $Force) {
    throw (Get-PanelText 'ps.migrate.registry_exists' @{ path = $configFile })
}

# `git show <объект>` в файл байт в байт. Аргументы — по правилам CommandLineToArgvW (каждый в
# кавычках, «\» перед кавычкой удваивается): данные не становятся флагами и не делятся.
function Save-GitShowBytes([string]$Repository, [string]$Object, [string]$Target) {
    $quote = { param([string]$v) '"' + [regex]::Replace([regex]::Replace($v, '(\\*)"', { param($m) ($m.Groups[1].Value * 2) + '\"' }), '(\\+)$', { param($m) $m.Groups[1].Value * 2 }) + '"' }
    $startInfo = New-Object Diagnostics.ProcessStartInfo
    $startInfo.FileName = (Get-Command git -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    # --end-of-options: ссылка, начинающаяся с «-», — объект, а не флаг git.
    $startInfo.Arguments = (@('-C', $Repository, 'show', '--end-of-options', $Object) | ForEach-Object { & $quote $_ }) -join ' '
    $startInfo.UseShellExecute = $false
    $startInfo.RedirectStandardOutput = $true
    $startInfo.CreateNoWindow = $true
    $process = [Diagnostics.Process]::Start($startInfo)
    try {
        $stream = [IO.File]::Create($Target)
        try { $process.StandardOutput.BaseStream.CopyTo($stream) } finally { $stream.Dispose() }
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) { throw (Get-PanelText 'ps.migrate.git_show_failed' @{ object = $Object; code = $process.ExitCode }) }
    }
    finally { $process.Dispose() }
}

$scratch = $null
try {
    if ($GitRef) {
        # Нужные файлы достаются из истории во временную папку.
        $scratch = Join-Path ([IO.Path]::GetTempPath()) ('ac-legacy-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Force -Path $scratch | Out-Null
        $files = @(& git -C $Repo ls-tree -r --name-only $GitRef -- panel/launch-all.ps1 agents/claude)
        if ($LASTEXITCODE -ne 0 -or $files.Count -eq 0) { throw (Get-PanelText 'ps.migrate.no_legacy_in_ref' @{ ref = $GitRef }) }
        foreach ($file in $files) {
            if ($file -ne 'panel/launch-all.ps1' -and $file -notmatch '^agents/claude/[^/]+/launch\.ps1$') { continue }
            $target = Join-Path $scratch ($file -replace '/', '\')
            New-Item -ItemType Directory -Force -Path (Split-Path $target -Parent) | Out-Null
            # Байты — потоком процесса прямо в файл: перенаправление PowerShell 5.1 перекодировало
            # бы их, а строка для cmd, собранная из имён файлов истории, отдала бы их разбору cmd.
            Save-GitShowBytes $Repo ('{0}:{1}' -f $GitRef, $file) $target
        }
        $LegacyRepo = $scratch
    }
    if (-not $LegacyRepo) { throw (Get-PanelText 'ps.migrate.no_source') }

    $bots = @(Get-LegacyClaudeBotList (Join-Path $LegacyRepo 'panel\launch-all.ps1'))
    if ($bots.Count -eq 0) { throw (Get-PanelText 'ps.migrate.empty_list') }

    $agents = @()
    $workDirs = @()
    foreach ($bot in $bots) {
        $id = [string]$bot.Dir
        if (-not (Test-AgentId $id)) { throw (Get-PanelText 'ps.migrate.bad_id' @{ id = $id }) }
        $launcher = Join-Path $LegacyRepo "agents\claude\$id\launch.ps1"
        if (-not (Test-Path -LiteralPath $launcher)) { throw (Get-PanelText 'ps.migrate.no_launcher' @{ path = $launcher }) }
        $legacy = ConvertFrom-LegacyClaudeLauncher $launcher
        if ($legacy.WorkDir) { $workDirs += $legacy.WorkDir }

        $promptRel = "agents/$id/prompt.md"
        Write-Utf8NoBomAtomic (Join-Path $OutHome ($promptRel -replace '/', '\')) ($legacy.Prompt + "`n")
        # Модель: у списка в панели и у launcher'а она совпадает; при расхождении
        # прав launcher — именно её он передавал рантайму.
        $model = $(if ($legacy.DefaultModel) { $legacy.DefaultModel } else { [string]$bot.DefaultModel })
        $agents += [ordered]@{
            id = $id; engine = 'claude'; project = $ProjectId
            purpose = [string]$bot.Purpose; role = [string]$bot.Role
            defaultModel = $model; promptFile = $promptRel; enabled = $true
        }
    }

    $distinct = @($workDirs | Select-Object -Unique)
    if ($distinct.Count -ne 1) { throw (Get-PanelText 'ps.migrate.work_dirs' @{ dirs = ($distinct -join ' | ') }) }
    $workDir = $distinct[0]
    $name = $(if ($ProjectName) { $ProjectName } else { Split-Path $workDir -Leaf })

    $config = [ordered]@{
        version    = 1
        panelTitle = $PanelTitle
        projects   = @([ordered]@{ id = $ProjectId; name = $name; workDir = $workDir; isolation = 'shared-user' })
        agents     = $agents
    }
    Write-Utf8NoBomAtomic $configFile ((ConvertTo-Json -InputObject $config -Depth 6) + "`n")
    Write-Host (Get-PanelText 'ps.migrate.done' @{ path = $configFile; project = $name; count = $agents.Count }) -ForegroundColor Green
    [pscustomobject]@{ ConfigFile = $configFile; Agents = $agents.Count; WorkDir = $workDir }
}
finally {
    # Уборка временной папки при выходе: её неудача на итог переезда не влияет.
    if ($scratch) { Remove-Item -LiteralPath $scratch -Recurse -Force -ErrorAction SilentlyContinue }
}
