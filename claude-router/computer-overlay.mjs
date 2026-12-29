// Плашка, свечение по краям и курсор агента на macOS и Linux — как у Windows
// (computer-win.ps1): владелец видит, что компьютером управляет агент, и может забрать
// управление Ctrl+Esc. Отдельный процесс Electron программы Liver; его запускает и ведёт
// ownerGuard (computer-guard.mjs; процесс поднимает computer-ui.mjs) сообщениями канала Node (process.send / "message"; stdin у
// Electron на Windows закрыт сразу, канал работает везде):
//   вход:  {"cmd":"show"} | {"cmd":"hide","id":N} | {"cmd":"point","x":X,"y":Y} | {"cmd":"taken"}
//          | {"cmd":"mode","mouse":true|false} — подсказка плашки: при резерве "mouse" мышью
//          водят скрипты агента, и забрать управление можно только Ctrl+Esc
//   выход: {"ready":true,"shortcut":true|false} — shortcut: удалось ли занять Ctrl+Esc (на
//          Wayland и когда сочетание занято системой — нет) | {"ack":N} | {"event":"stop"}
// Окна прозрачны для мыши и не берут фокус: агент кликает сквозь них. Ввод человека здесь
// не блокируется — без прав администратора эти системы этого не дают; забрать управление
// можно и движением мыши. Тексты — LIVER_COMPUTER_UI (uiTexts), как у Windows.

import { app, BrowserWindow, globalShortcut, screen } from "electron";

import { FRAME_COLOR, frameLook, frameStrips, stripPixels } from "./computer-frame.mjs";

const ui = (() => { try { return JSON.parse(process.env.LIVER_COMPUTER_UI ?? "{}"); } catch { return {}; } })();
const send = (message) => { try { process.send?.(message); } catch { /* родитель ушёл */ } };
const esc = (text) => String(text ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Рамка — четыре холста, по одному на полосу: полосы не перекрываются, у каждого пикселя одна
// плотность (computer-frame.mjs; функции — текстом, те же, что проверяют тесты). Размер — по
// настоящему окну в пикселях экрана; окно изменилось — рамка рисуется заново.
const PAGE = `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;height:100%;overflow:hidden;background:transparent;font:600 15px -apple-system,"Segoe UI",Ubuntu,sans-serif;user-select:none;cursor:default}
#glow{position:fixed;inset:0;pointer-events:none}#glow canvas{position:absolute}
#bar{position:fixed;top:10px;left:50%;transform:translateX(-50%);background:#2f7cf6;color:#fff;padding:8px 16px;border-radius:10px;box-shadow:0 4px 16px rgba(0,0,0,.25);white-space:nowrap;display:none}
#bar small{display:block;font-weight:400;opacity:.9;font-size:12px;margin-top:2px}
#cur{position:fixed;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;background:rgba(47,124,246,.85);border:2px solid #fff;box-shadow:0 0 8px rgba(47,124,246,.9);display:none}
#cur span{position:absolute;left:22px;top:-2px;background:#2f7cf6;color:#fff;font-size:11px;padding:1px 6px;border-radius:6px;white-space:nowrap}
body.taken #glow,body.taken #cur{display:none}
</style><div id="glow"></div><div id="bar">${esc(ui.banner)}<small id="hint">${esc(ui.hint)}</small></div><div id="cur"><span>${esc(ui.agent)}</span></div>
<script>const frameStrips = ${frameStrips};
const stripPixels = ${stripPixels};
let frame = null;
function paint(look, color) {
  frame = [look, color];
  const box = document.getElementById("glow"), k = devicePixelRatio || 1;
  const width = Math.round(innerWidth * k), height = Math.round(innerHeight * k);
  box.replaceChildren();
  for (const s of frameStrips(width, height, look.alphas.length)) {
    const c = document.createElement("canvas");
    c.width = s.w; c.height = s.h;
    Object.assign(c.style, { left: s.x / k + "px", top: s.y / k + "px", width: s.w / k + "px", height: s.h / k + "px" });
    c.getContext("2d").putImageData(new ImageData(stripPixels(s, width, height, look, color), s.w, s.h), 0, 0);
    box.append(c);
  }
}
addEventListener("resize", () => { if (frame) paint(frame[0], frame[1]); });</script>`;

app.commandLine.appendSwitch("disable-gpu-compositing");
app.dock?.hide();
const windows = new Map(); // id монитора → { win, bounds }
let visible = false;

function build() {
  for (const { win } of windows.values()) win.destroy();
  windows.clear();
  const primary = screen.getPrimaryDisplay().id;
  for (const display of screen.getAllDisplays()) {
    const win = new BrowserWindow({
      ...display.bounds, show: false, frame: false, transparent: true, resizable: false, movable: false, focusable: false,
      skipTaskbar: true, hasShadow: false, alwaysOnTop: true, enableLargerThanScreen: true,
      webPreferences: { sandbox: true, contextIsolation: true, spellcheck: false },
    });
    win.setIgnoreMouseEvents(true);
    win.setAlwaysOnTop(true, "screen-saver");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    // macOS: окна нет на снимках экрана — агент видит экран без плашки. Linux снимает
    // и окно: перед снимком его прячут (команда hide с подтверждением).
    win.setContentProtection(true);
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`);
    // Вид — в пикселях экрана (Retina — вдвое): толщина в CSS-пикселях одна на любом мониторе.
    const look = JSON.stringify([frameLook(display.scaleFactor || 1), FRAME_COLOR]).slice(1, -1);
    win.webContents.once("did-finish-load", () => run(win, `paint(${look})`));
    if (display.id === primary) win.webContents.once("did-finish-load", () => win.webContents.executeJavaScript('document.getElementById("bar").style.display="block"').catch(() => {}));
    windows.set(display.id, { win, bounds: display.bounds });
  }
}

const run = (win, code) => win.webContents.executeJavaScript(code).catch(() => {});

function show() {
  visible = true;
  for (const { win } of windows.values()) { run(win, 'document.body.classList.remove("taken")'); win.showInactive(); }
}

function hide() {
  visible = false;
  for (const { win } of windows.values()) win.hide();
}

function point(x, y) {
  for (const { win, bounds } of windows.values()) {
    const inside = x >= bounds.x && x < bounds.x + bounds.width && y >= bounds.y && y < bounds.y + bounds.height;
    run(win, `(() => { const c = document.getElementById("cur"); c.style.display = ${inside ? '"block"' : '"none"'}; c.style.left = "${Number(x) - bounds.x}px"; c.style.top = "${Number(y) - bounds.y}px"; })()`);
  }
}

app.whenReady().then(() => {
  build();
  for (const event of ["display-added", "display-removed", "display-metrics-changed"]) screen.on(event, () => { build(); if (visible) show(); });
  // Ctrl+Esc — как на Windows. Не зарегистрировалось (занято системой, Wayland) — остаётся
  // мышь; родитель узнаёт об этом из ready и резерв "mouse" не примет.
  let shortcut = false;
  try { shortcut = globalShortcut.register("Control+Escape", () => { hide(); send({ event: "stop" }); }) !== false && globalShortcut.isRegistered("Control+Escape"); } catch { shortcut = false; }
  process.on("message", (message) => {
    if (!message || typeof message !== "object") return;
    if (message.cmd === "show") show();
    else if (message.cmd === "hide") { hide(); setTimeout(() => send({ ack: message.id ?? 0 }), 120); }
    else if (message.cmd === "point") point(Number(message.x), Number(message.y));
    else if (message.cmd === "taken") hide();
    else if (message.cmd === "mode") {
      const text = JSON.stringify(String((message.mouse ? ui.hintStop : ui.hint) ?? ""));
      for (const { win } of windows.values()) run(win, `(() => { const h = document.getElementById("hint"); if (h) h.textContent = ${text}; })()`);
    }
  });
  // Родитель (сервер компьютера) ушёл — уходим и мы: висящая плашка без агента хуже никакой.
  process.on("disconnect", () => app.exit(0));
  if (!process.connected) app.exit(0);
  send({ ready: true, shortcut });
}).catch(() => app.exit(1));

app.on("window-all-closed", () => {});
app.on("will-quit", () => globalShortcut.unregisterAll());
