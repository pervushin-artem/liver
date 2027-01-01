# Открыть панель без консольного окна: поднять сервер панели и супервизор агентов и
# открыть программу Liver. Сюда ведут файлы запуска в папке install (Открыть панель.cmd,
# Запустить агентов.cmd) и ярлык автозапуска «Агенты (фон)» (install.ps1 -Autostart).
#
# Сам ничего не решает: open.mjs поднимает сервер, если он не запущен, и
# супервизор (panel\launch-all.ps1 -Headless), если его нет; второй запуск
# только показывает окно. Окно таблицы для отладки — «Консольная панель
# (отладка).cmd»; они с супервизором делят один мьютекс и вдвоём не встанут.
# Сообщения — на языке панели (panel\i18n.ps1), пока язык не выбран — по-английски.
#
# -NoBrowser — для автозапуска при входе в Windows: поднять всё, окно не открывать.
param([switch]$NoBrowser)

$repoRoot = Split-Path $PSScriptRoot -Parent
$openScript = Join-Path $repoRoot 'web-panel\open.mjs'
. (Join-Path $repoRoot 'panel\i18n.ps1')

function Show-PanelError([string]$Text) {
    # Окна консоли нет — ошибку некому прочитать, кроме как в диалоге.
    Add-Type -AssemblyName System.Windows.Forms
    [void][System.Windows.Forms.MessageBox]::Show($Text, (Get-PanelText 'ps.start.title'), 'OK', 'Error')
}

# Свой Node установочного файла, иначе системный (console-core\platform\bundled.mjs).
$node = Get-Command (Join-Path $repoRoot 'runtime\node\node.exe') -ErrorAction SilentlyContinue
if (-not $node) { $node = Get-Command node.exe -ErrorAction SilentlyContinue }
if (-not $node) {
    Show-PanelError (Get-PanelText 'ps.start.no_node')
    exit 1
}

# Прошлое обновление оборвалось — сначала вернуть прежнюю версию: open.mjs мог остаться от двух сразу
# (console-core\update-journal.mjs). Не вышло — причину скажет сам open.mjs.
$updateDir = Join-Path $repoRoot '.liver-update'
if (Test-Path -LiteralPath (Join-Path $updateDir 'update.json')) { & $node.Source (Join-Path $updateDir 'resume.mjs') 2>&1 | Out-Null }

$arguments = @($openScript)
if ($NoBrowser) { $arguments += '--no-browser' }
# Консоль этого процесса скрыта, node её наследует — нового окна не появится. Вывод node —
# UTF-8: без этого кириллица в сообщении об ошибке пришла бы кракозябрами.
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }
$output = & $node.Source @arguments 2>&1 | Out-String
if ($LASTEXITCODE -ne 0) {
    Show-PanelError ((Get-PanelText 'ps.start.failed') + "`n`n" + $output.Trim())
    exit 1
}
