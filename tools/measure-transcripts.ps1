# Цена прохода супервизора Windows по транскриптам агентов Claude общего режима: Get-TranscriptActivity и
# Get-TranscriptLastMessageTime (panel\agent-activity.ps1) — то же, что tools\measure-transcripts.mjs у Node.
# Шаг checks.yml «Measure transcripts»; только отчёт — валит лишь неверный ответ (код 1).
#
#   powershell -File tools\measure-transcripts.ps1 [-Mb <размер>] [-Agents <число>]
#
# Транскрипт один, у агентов на него жёсткие ссылки: файлов много, диска — на один.
param([int]$Mb = 300, [int]$Agents = 20, [int]$Passes = 40)

$ErrorActionPreference = 'Stop'
$panel = Join-Path (Split-Path $PSScriptRoot -Parent) 'panel'
. (Join-Path $panel 'agent-status.ps1')
. (Join-Path $panel 'agent-activity.ps1')

$dir = Join-Path ([IO.Path]::GetTempPath()) ('liver-transcripts-{0}' -f [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $dir
$utf8 = New-Object Text.UTF8Encoding $false

function Get-Record([string]$Type, [string]$Content) {
    return '{{"type":"{0}","timestamp":"{1}","message":{{"content":[{2}]}}}}' -f $Type, (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ', [Globalization.CultureInfo]::InvariantCulture), $Content
}

# Один проход по всем агентам, мс.
function Measure-Pass([string[]]$Paths, [bool]$Busy) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    foreach ($path in $Paths) {
        if ([bool](Get-TranscriptActivity $path).Busy -ne $Busy) { throw "wrong activity, expected busy=$Busy" }
        $null = Get-TranscriptLastMessageTime $path
    }
    return $clock.Elapsed.TotalMilliseconds
}

function Format-Passes([double[]]$Values) {
    $sorted = @($Values | Sort-Object)
    return [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0:0.00} ms (worst {1:0.00} ms)', $sorted[[int][Math]::Floor($sorted.Count / 2)], $sorted[-1])
}

try {
    $file = Join-Path $dir '0.jsonl'
    $block = $utf8.GetBytes(((Get-Record 'user' ('{"type":"tool_result","content":"' + ('x' * 4000) + '"}')) + "`n") * 256)
    $stream = [IO.File]::Create($file)
    try { for ($size = [long]0; $size -lt $Mb * 1MB; $size += $block.Length) { $stream.Write($block, 0, $block.Length) } }
    finally { $stream.Dispose() }
    $paths = @($file) + @(for ($i = 1; $i -lt $Agents; $i++) { (New-Item -ItemType HardLink -Path (Join-Path $dir "$i.jsonl") -Value $file).FullName })

    $first = Measure-Pass $paths $true
    $quiet = @(for ($i = 0; $i -lt $Passes; $i++) { Measure-Pass $paths $true })
    $changed = @(for ($i = 0; $i -lt $Passes; $i++) {
        $idle = ($i % 2 -eq 0)
        [IO.File]::AppendAllText($file, (Get-Record 'assistant' $(if ($idle) { '{"type":"text","text":"done"}' } else { '{"type":"tool_use","name":"Bash"}' })) + "`n", $utf8)
        # Запись по другой жёсткой ссылке в сведениях этой видна не сразу: открыть и закрыть — обновить их.
        foreach ($path in $paths) { [IO.File]::Open($path, 'Open', 'Read', 'ReadWrite').Dispose() }
        Measure-Pass $paths (-not $idle)
    })
    Write-Output ("transcripts PowerShell: {0} agents, {1} MB each: first pass {2}; unchanged pass {3}; changed pass {4}" -f $Agents, $Mb, (Format-Passes @($first)), (Format-Passes $quiet), (Format-Passes $changed))
}
catch { Write-Output "transcripts measure failed: $($_.Exception.Message)"; exit 1 }
finally { Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue }
