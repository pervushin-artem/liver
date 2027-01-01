# Управление компьютером на Windows для claude-router/computer.mjs: снимок экрана, мышь,
# клавиатура. Один процесс на сессию, пока он нужен: после простоя его закрывает
# computer-helper.mjs (конец stdin), при следующей команде поднимает новый. Команды — строками
# JSON на stdin, ответы — строками JSON на stdout. Сам ничего не решает: что и когда делать,
# решает computer.mjs, а разрешено ли вообще — роутер (только личка владельца).
#
# Пока агент работает (с первого действия до computer_done или 30 секунд без действий):
# - вверху основного экрана плашка «Компьютером управляет агент · Ctrl+Esc — забрать
#   управление» поверх синего свечения по краям всех мониторов; курсор — большая
#   стрелка с подписью «Агент». Надписи — на языке панели (LIVER_COMPUTER_UI от computer.mjs);
# - мышь и клавиатура человека не действуют (перехват ввода): за компьютером один хозяин.
#   Срабатывает только Ctrl+Esc — управление сразу у человека, и агент закрыт до нового
#   сообщения владельца (это решает роутер). Ctrl+Alt+Del Windows не даёт перехватить.
# Плашка, свечение и курсор на снимки экрана не попадают; клики проходят сквозь них.
# Процесс завершился — перехват ввода снимает сама Windows, курсор возвращается при
# выходе, а после аварии — при следующем запуске помощника.
#
# Зажатые агентом клавиши и кнопки (computer_hold) держатся между командами и отпускаются
# при computer_done, через 30 секунд без действий, по Ctrl+Esc человека и при выходе
# процесса (конец stdin). Каждый ответ сообщает, что зажато: если процесс убит, новый
# отпускает то же (unstick).
#
# Координаты — физические пиксели общего рабочего стола (процесс понимает масштаб, иначе
# при 125–150 % Windows подсовывает «логические» и клик промахивается). Текст приходит в
# base64 (UTF-8): кириллица не зависит от кодировки консоли.

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

# Плашка, курсор и перехват ввода (LiverOverlay), снимок, мышь и клавиатура (LiverDesk) — C#.
. (Join-Path $PSScriptRoot 'computer-win-native.ps1')
# Окно в фокусе, уровни целостности (UIPI) и вывод окна вперёд — команды foreground, target, raise.
. (Join-Path $PSScriptRoot 'computer-win-focus.ps1')

[LiverDesk]::Init()
# Надписи владельцу на языке панели (computer.mjs → LIVER_COMPUTER_UI).
if ($env:LIVER_COMPUTER_UI) {
  try {
    $ui = $env:LIVER_COMPUTER_UI | ConvertFrom-Json
    if ($ui.agent) { [LiverOverlay]::TextAgent = [string]$ui.agent }
    if ($ui.banner) { [LiverOverlay]::TextBanner = [string]$ui.banner }
    if ($ui.hint) { [LiverOverlay]::TextHint = [string]$ui.hint }
    if ($ui.taken) { [LiverOverlay]::TextTaken = [string]$ui.taken }
  } catch { }
}
# Курсор после прошлой аварии — обратно к обычному; курсор работающего агента не трогать.
[LiverOverlay]::RestoreAbandonedCursors()
[LiverOverlay]::Start()

$named = @{
  'enter' = 0x0D; 'return' = 0x0D; 'tab' = 0x09; 'esc' = 0x1B; 'escape' = 0x1B; 'space' = 0x20;
  'backspace' = 0x08; 'delete' = 0x2E; 'del' = 0x2E; 'insert' = 0x2D; 'home' = 0x24; 'end' = 0x23;
  'pageup' = 0x21; 'pagedown' = 0x22; 'left' = 0x25; 'up' = 0x26; 'right' = 0x27; 'down' = 0x28;
  'ctrl' = 0x11; 'control' = 0x11; 'shift' = 0x10; 'alt' = 0x12; 'win' = 0x5B; 'cmd' = 0x5B; 'super' = 0x5B;
  'printscreen' = 0x2C; 'capslock' = 0x14; 'menu' = 0x5D
}
# Эти клавиши — «расширенные»: без флага часть программ видит цифровую клавиатуру.
$extendedKeys = @(0x2E, 0x2D, 0x24, 0x23, 0x21, 0x22, 0x25, 0x26, 0x27, 0x28, 0x5B, 0x5D)

function Resolve-Key([string]$name) {
  $n = $name.Trim().ToLowerInvariant()
  if ($named.ContainsKey($n)) { return [int]$named[$n] }
  if ($n -match '^f([1-9]|1[0-9]|2[0-4])$') { return 0x6F + [int]$Matches[1] }
  if ($n -match '^[a-z0-9]$') { return [int][char]$n.ToUpperInvariant() }
  throw "неизвестная клавиша: $name"
}

# Человек нажал Ctrl+Esc — до команды resume агент ничего не делает: её присылает роутер,
# только когда владелец снова написал в личку.
function Assert-Free {
  if ([LiverOverlay]::StopRequested) { throw 'STOPPED' }
  [LiverOverlay]::Activate()
}

# Зажатые на время действия клавиши (modifiers) и путь «как рукой» (path, stepMs).
function Invoke-Held($cmd, [scriptblock]$body) {
  $vks = [uint16[]]@(@($cmd.mods) | Where-Object { $_ } | ForEach-Object { Resolve-Key ([string]$_) })
  $ext = [bool[]]@($vks | ForEach-Object { $extendedKeys -contains [int]$_ })
  if ($vks.Count) { [LiverDesk]::KeysDown($vks, $ext) }
  try { & $body } finally { if ($vks.Count) { [LiverDesk]::KeysUp($vks, $ext) } }
}
# Клавиши команды: коды, «расширенность» и имена (для ответа, что зажато). Неизвестная
# клавиша — ошибка до того, как что-то нажато.
function Resolve-Keys($cmd) {
  $names = [string[]]@(@($cmd.keys) | Where-Object { $_ } | ForEach-Object { ([string]$_).Trim().ToLowerInvariant() })
  $vks = [uint16[]]@($names | ForEach-Object { Resolve-Key $_ })
  $ext = [bool[]]@($vks | ForEach-Object { $extendedKeys -contains [int]$_ })
  return @{ names = $names; vks = $vks; ext = $ext }
}
function Invoke-Glide($cmd) {
  if ($cmd.path) { [LiverDesk]::Glide([int[]]@($cmd.path), [Math]::Max(1, [int]$cmd.stepMs)) }
}

function Invoke-Op($cmd) {
  # Допуск сверки курсора до нажатия (LiverDesk.Place) — из команды; нет его — не сверять.
  [LiverDesk]::Tolerance = $(if ($null -ne $cmd.tolerance) { [int]$cmd.tolerance } else { -1 })
  # Отпустить можно всегда, даже на заблокированном экране и после Ctrl+Esc.
  if (@('release', 'up', 'unstick', 'idle', 'stop', 'rest') -notcontains $cmd.op -and -not [LiverDesk]::DesktopAvailable()) { throw 'экран заблокирован: разблокируйте компьютер' }
  if (@('screenshot', 'windows', 'move', 'click', 'drag', 'scroll', 'type', 'keys', 'down', 'moveBy', 'keep', 'raise') -contains $cmd.op) { Assert-Free }
  switch ($cmd.op) {
    'screens' {
      $c = [LiverDesk]::Cursor()
      $list = @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object { @{ x = $_.Bounds.X; y = $_.Bounds.Y; w = $_.Bounds.Width; h = $_.Bounds.Height; primary = $_.Primary } })
      return @{ screens = $list; cx = $c.X; cy = $c.Y }
    }
    'screenshot' {
      $r = [LiverDesk]::Screenshot([string]$cmd.path, [int]$cmd.x, [int]$cmd.y, [int]$cmd.w, [int]$cmd.h, [int]$cmd.maxW, [int]$cmd.maxH, ($cmd.cursor -ne $false))
      $c = [LiverDesk]::Cursor()
      return @{ ow = $r[0]; oh = $r[1]; cx = $c.X; cy = $c.Y }
    }
    'windows' {
      $list = @([LiverDesk]::ListWindows(40) | ForEach-Object { @{ id = $_.Id; title = $_.Title; app = $_.App; x = $_.X; y = $_.Y; w = $_.W; h = $_.H } })
      return @{ windows = $list }
    }
    # Окно в фокусе, окно под точкой или по номеру, вывод вперёд (UIPI, computer-win-focus.ps1).
    { @('foreground', 'target', 'raise') -contains $_ } { return Invoke-FocusOp $cmd }
    'resume' { [LiverOverlay]::StopRequested = $false; return @{} }
    # Остановка, случившаяся при прежнем процессе: новый начинает с неё (computer-process.mjs).
    'stop' { [LiverOverlay]::StopRequested = $true; return @{} }
    # Можно ли закрыть помощника: ввод у человека, плашки нет, ничего не зажато.
    'rest' { return @{ rest = ([LiverOverlay]::AtRest() -and -not [LiverDesk]::AnyHeld()) } }
    # Резерв (computer_reserve): плашка и перехват держатся без действий; после Ctrl+Esc — STOPPED (Assert-Free).
    'keep' { return @{} }
    # Простой ввода человека — и на заблокированном экране: ничего не нажимает и не перехватывает.
    'idle' { $ms = [LiverDesk]::IdleMs(); if ($ms -lt 0) { return @{} }; return @{ idleMs = $ms } }
    # stopped — владелец нажал Ctrl+Esc до «закончил»: аренда тогда ему, а не следующему агенту.
    'release' { [LiverOverlay]::Release(); return @{ stopped = [LiverOverlay]::StopRequested } }
    'move' { Invoke-Held $cmd { Invoke-Glide $cmd; [LiverDesk]::Move([int]$cmd.x, [int]$cmd.y) }; return @{} }
    'click' { Invoke-Held $cmd { Invoke-Glide $cmd; [LiverDesk]::Click([int]$cmd.x, [int]$cmd.y, [string]$cmd.button, [int]$cmd.count) }; return @{} }
    'drag' {
      Invoke-Held $cmd {
        Invoke-Glide $cmd
        if ($cmd.dragPath) { [LiverDesk]::DragPath([int]$cmd.x, [int]$cmd.y, [int[]]@($cmd.dragPath), [int]$cmd.toX, [int]$cmd.toY, [Math]::Max(1, [int]$cmd.stepMs)) }
        else { [LiverDesk]::Drag([int]$cmd.x, [int]$cmd.y, [int]$cmd.toX, [int]$cmd.toY) }
      }
      return @{}
    }
    'scroll' { Invoke-Held $cmd { Invoke-Glide $cmd; [LiverDesk]::Scroll([int]$cmd.x, [int]$cmd.y, [int]$cmd.clicks) }; return @{} }
    'type' { [LiverDesk]::Type([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$cmd.text))); return @{} }
    'keys' {
      $vks = [uint16[]]@($cmd.keys | ForEach-Object { Resolve-Key $_ })
      $ext = [bool[]]@($vks | ForEach-Object { $extendedKeys -contains [int]$_ })
      [LiverDesk]::Keys($vks, $ext)
      return @{}
    }
    # Нажать и держать (computer_hold): клавиши и/или кнопка мыши там, где курсор.
    'down' {
      $k = Resolve-Keys $cmd
      if ($k.vks.Count) { [LiverDesk]::HoldKeys($k.vks, $k.ext, $k.names) }
      if ($cmd.button) { [LiverDesk]::HoldButton([string]$cmd.button) }
      return @{}
    }
    # Отпустить зажатое: названное или всё (all). После Ctrl+Esc всё уже отпущено — сказать агенту.
    'up' {
      if ($cmd.all) { [LiverDesk]::ReleaseHeld() }
      else {
        $k = Resolve-Keys $cmd
        if ($k.vks.Count) { [LiverDesk]::UnholdKeys($k.vks) }
        if ($cmd.button) { [LiverDesk]::UnholdButton([string]$cmd.button) }
      }
      if ([LiverOverlay]::StopRequested) { throw 'STOPPED' }
      return @{}
    }
    'unstick' {
      $k = Resolve-Keys $cmd
      [LiverDesk]::Unstick($k.vks, $k.ext, [string[]]@(@($cmd.buttons) | Where-Object { $_ }))
      return @{}
    }
    # Относительный сдвиг мыши (computer_move_by): шаги [dx1, dy1, …] через stepMs.
    'moveBy' { [LiverDesk]::MoveBy([int[]]@($cmd.steps), [Math]::Max(0, [int]$cmd.stepMs)); return @{} }
    default { throw "неизвестная команда: $($cmd.op)" }
  }
}

try {
  while ($null -ne ($line = [Console]::In.ReadLine())) {
    if (-not $line.Trim()) { continue }
    $id = $null
    try {
      $cmd = $line | ConvertFrom-Json
      $id = $cmd.id
      $result = Invoke-Op $cmd
      $result.id = $id
      $result.ok = $true
    } catch {
      # Остановка (LiverDesk.CheckStop) и отказ Windows поставить курсор (NOPLACE) изнутри метода
      # .NET приходят обёрнутыми — достать код.
      $err = $_.Exception
      $inner = $err; while ($inner.InnerException) { $inner = $inner.InnerException }
      $result = @{ id = $id; ok = $false; error = $(if (@('STOPPED', 'NOPLACE') -contains $inner.Message) { $inner.Message } else { $err.Message }) }
    }
    # Что зажато — в каждом ответе: computer.mjs отпустит это, если процесс упадёт.
    $result.heldKeys = @([LiverDesk]::HeldKeyNames())
    $result.heldButtons = @([LiverDesk]::HeldButtonNames())
    [Console]::Out.WriteLine(($result | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
  }
} finally {
  # Сессия закончилась: зажатое отпустить, ввод человеку, обычный курсор, плашку убрать.
  # Курсор возвращает Release, и только свой: подменить его мог уже другой агент.
  try { [LiverDesk]::ReleaseHeld() } catch { }
  try { [LiverOverlay]::Release() } catch { [LiverOverlay]::RestoreCursors() }
}
