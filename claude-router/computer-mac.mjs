// Управление компьютером на macOS: screencapture, sips, cliclick и CoreGraphics через JXA
// (computer.mjs — сессия управления).
import { normKey, pairs } from "./computer-input.mjs";
import { run, warnDefault } from "./computer-process.mjs";

// --- macOS: screencapture, sips, cliclick --------------------------------------------
const MAC_KEYS = { enter: "return", return: "return", esc: "esc", escape: "esc", tab: "tab", space: "space", backspace: "delete", delete: "fwd-delete", del: "fwd-delete",
  home: "home", end: "end", pageup: "page-up", pagedown: "page-down", left: "arrow-left", right: "arrow-right", up: "arrow-up", down: "arrow-down" };
const MAC_MODS = { ctrl: "ctrl", control: "ctrl", shift: "shift", alt: "alt", option: "alt", cmd: "cmd", win: "cmd", super: "cmd" };

export function macKeys(keys) {
  const names = keys.map((k) => String(k).trim().toLowerCase());
  const mods = names.slice(0, -1).map((m) => { if (!MAC_MODS[m]) throw new Error(`неизвестная клавиша: ${m}`); return MAC_MODS[m]; });
  const last = names.at(-1);
  let press;
  if (MAC_KEYS[last]) press = `kp:${MAC_KEYS[last]}`;
  else if (/^f([1-9]|1[0-6])$/.test(last)) press = `kp:${last}`;
  else if (/^[a-z0-9]$/.test(last)) press = `t:${last}`;
  else throw new Error(`неизвестная клавиша: ${last}`);
  return [...(mods.length ? [`kd:${mods.join(",")}`] : []), press, ...(mods.length ? [`ku:${mods.join(",")}`] : [])];
}

const MAC_WINDOWS_JXA = `const se = Application("System Events"); const out = [];
se.processes.whose({ visible: true })().forEach((p) => { try { p.windows().forEach((w, i) => { const pos = w.position(), sz = w.size();
out.push({ id: p.name() + "#" + i, app: p.name(), title: w.name() || "", x: pos[0], y: pos[1], w: sz[0], h: sz[1] }); }); } catch (e) {} });
JSON.stringify(out.filter((w) => w.title));`;

// Чего cliclick не умеет — прокрутка, удержание обычных клавиш и правой/средней кнопки, все
// мониторы и проверка разрешений — делает CoreGraphics через JavaScript for Automation
// (osascript -l JavaScript, есть в каждом macOS). До 16.12.2026 этого на Mac не было вовсе.
// Коды клавиш — kVK_* из HIToolbox/Events.h.
export const MAC_KEYCODES = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
  1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23, 9: 25, 7: 26, 8: 28, 0: 29, o: 31, u: 32, i: 34, p: 35, l: 37, j: 38, k: 40, n: 45, m: 46,
  enter: 36, return: 36, tab: 48, space: 49, backspace: 51, esc: 53, escape: 53, delete: 117, del: 117,
  home: 115, end: 119, pageup: 116, pagedown: 121, left: 123, right: 124, down: 125, up: 126,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
  shift: 56, ctrl: 59, control: 59, alt: 58, option: 58, cmd: 55, win: 55, super: 55,
};
// Флаги модификаторов CGEventFlags: прокрутка с shift — вбок, с cmd/ctrl — масштаб.
const MAC_FLAGS = { shift: 0x20000, ctrl: 0x40000, alt: 0x80000, cmd: 0x100000 };
// Кнопки: [нажать, отпустить, номер] — kCGEventRightMouseDown/Up, kCGEventOtherMouseDown/Up.
const MAC_BUTTONS = { right: [3, 4, 1], middle: [25, 26, 2] };

/** Сценарий JXA: список событий из JSON-аргумента — CGEventPost; "info" — мониторы, курсор, разрешения. */
export const MAC_EVENTS_JXA = `ObjC.import("CoreGraphics"); ObjC.import("AppKit"); ObjC.import("ApplicationServices");
// Новых функций может не быть в описаниях моста JXA (CI macOS: нет CGPreflightScreenCaptureAccess):
// тогда — объявить самим; не вышло — разрешение «неизвестно», и это не мешает работе.
const bind = (name, sig) => { if (typeof $[name] !== "function") { try { ObjC.bindFunction(name, sig); } catch (e) {} } return typeof $[name] === "function"; };
bind("CGPreflightScreenCaptureAccess", ["bool", []]);
bind("AXIsProcessTrusted", ["bool", []]);
bind("CGEventCreateScrollWheelEvent2", ["void *", ["void *", "int", "unsigned int", "int", "int", "int"]]);
const ask = (name) => (typeof $[name] === "function" ? Boolean($[name]()) : null);
function run(argv) {
  const ops = JSON.parse(argv[0]);
  const here = () => $.CGEventGetLocation($.CGEventCreate(null));
  if (ops === "info") {
    const list = $.NSScreen.screens; const top = list.objectAtIndex(0).frame.size.height; const screens = [];
    for (let i = 0; i < list.count; i++) { const f = list.objectAtIndex(i).frame;
      screens.push({ x: f.origin.x, y: top - (f.origin.y + f.size.height), w: f.size.width, h: f.size.height, primary: i === 0 }); }
    const at = here();
    return JSON.stringify({ screens, cx: at.x, cy: at.y, ax: ask("AXIsProcessTrusted"), rec: ask("CGPreflightScreenCaptureAccess") });
  }
  for (const o of ops) {
    let e = null;
    if (o.t === "scroll") e = $.CGEventCreateScrollWheelEvent2(null, 1, 2, o.dy, o.dx, 0);
    else if (o.t === "key") e = $.CGEventCreateKeyboardEvent(null, o.code, o.down);
    else if (o.t === "mouse") e = $.CGEventCreateMouseEvent(null, o.type, here(), o.button);
    if (!e) throw new Error("событие не создано: " + o.t);
    if (o.flags) $.CGEventSetFlags(e, o.flags);
    $.CGEventPost(0, e);
    delay(0.01);
  }
  return "ok";
}`;

export const MAC_ACCESS_TEXT = "Mac не дал управлять мышью и клавиатурой: владельцу нужно открыть Системные настройки → Конфиденциальность и безопасность → Универсальный доступ и включить там программу, из которой запущен агент (Liver или Терминал), затем перезапустить агента";
export const MAC_SCREEN_TEXT = "Mac не дал снимать экран: владельцу нужно открыть Системные настройки → Конфиденциальность и безопасность → Запись экрана и включить там программу, из которой запущен агент (Liver или Терминал), затем перезапустить агента";
const signed = (n) => (n < 0 ? String(n) : `+${n}`);

export function macDriver({ exec = run, warn = warnDefault } = {}) {
  const click = (...args) => exec("cliclick", args);
  const events = (ops) => exec("osascript", ["-l", "JavaScript", "-e", MAC_EVENTS_JXA, JSON.stringify(ops)]);
  // Зажатое: имя → модификатор cliclick (mod) или код клавиши CoreGraphics (code).
  const keysHeld = new Map();
  const buttonsHeld = new Set();
  let access = { ax: true, rec: true }; // по последнему «screens»; не узнали — не мешаем
  const heldInfo = () => ({ heldKeys: [...keysHeld.keys()], heldButtons: [...buttonsHeld] });
  const release = async (keys = [...keysHeld.keys()], buttons = [...buttonsHeld]) => {
    keys = keys.filter((k) => keysHeld.has(k)).reverse();
    buttons = buttons.filter((b) => buttonsHeld.has(b));
    if (!keys.length && !buttons.length) return heldInfo();
    const mods = keys.filter((k) => keysHeld.get(k).mod).map((k) => keysHeld.get(k).mod);
    const plain = keys.filter((k) => !keysHeld.get(k).mod).map((k) => ({ t: "key", code: keysHeld.get(k).code, down: false }));
    const other = buttons.filter((b) => b !== "left").map((b) => ({ t: "mouse", type: MAC_BUTTONS[b][1], button: MAC_BUTTONS[b][2] }));
    keys.forEach((k) => keysHeld.delete(k));
    buttons.forEach((b) => buttonsHeld.delete(b));
    if (plain.length || other.length) await events([...plain, ...other]);
    const list = [...(mods.length ? [`ku:${mods.join(",")}`] : []), ...(buttons.includes("left") ? ["du:."] : [])];
    if (list.length) await click(...list);
    return heldInfo();
  };
  const needAccess = () => { if (!access.ax) throw new Error(MAC_ACCESS_TEXT); };
  // -w — пауза после каждого события: шаг пути. Клавиши зажаты на всё действие.
  const glide = (path) => pairs(path).map(([px, py]) => `m:${px},${py}`);
  const act = (op, middle) => {
    needAccess();
    const mods = op.mods?.length ? op.mods.map((m) => MAC_MODS[m]).join(",") : null;
    const list = [...(mods ? [`kd:${mods}`] : []), ...glide(op.path), ...middle, ...(mods ? [`ku:${mods}`] : [])];
    return op.path?.length ? click("-w", String(op.stepMs ?? 8), ...list) : click(...list);
  };
  return {
    async call(op) {
      switch (op.op) {
        case "screens": {
          // Точки (а не пиксели Retina), все мониторы, верх-лево основного — 0,0: так же
          // считают cliclick и screencapture -R.
          const info = JSON.parse((await events("info")).trim());
          access = { ax: info.ax !== false, rec: info.rec !== false };
          return { screens: info.screens, cx: Number(info.cx), cy: Number(info.cy) };
        }
        case "screenshot":
          // Без разрешения «Запись экрана» снимок — только обои: агент слеп, а не видит ошибку.
          if (!access.rec) throw new Error(MAC_SCREEN_TEXT);
          await exec("screencapture", ["-x", ...(op.cursor !== false ? ["-C"] : []), "-R", `${op.x},${op.y},${op.w},${op.h}`, op.path]);
          await exec("sips", ["-z", String(op.oh), String(op.ow), op.path]);
          return { ow: op.ow, oh: op.oh };
        case "windows": {
          // System Events — то же разрешение «Универсальный доступ», что нужно cliclick. Точки, как у cliclick.
          const out = await exec("osascript", ["-l", "JavaScript", "-e", MAC_WINDOWS_JXA]);
          const windows = JSON.parse(out.trim() || "[]").filter((w) => w.w >= 50 && w.h >= 30).slice(0, 40);
          return { windows };
        }
        case "resume": return {};
        case "release": return release();
        case "down": {
          needAccess();
          const keys = [].concat(op.keys ?? []).map((k) => normKey(k)).filter((k) => !keysHeld.has(k));
          const unknown = keys.find((k) => MAC_KEYCODES[k] === undefined);
          if (unknown) throw new Error(`неизвестная клавиша: ${unknown}`);
          const button = op.button && !buttonsHeld.has(op.button) ? op.button : null;
          if (button && button !== "left" && !MAC_BUTTONS[button]) throw new Error(`неизвестная кнопка: ${button}`);
          if (!keys.length && !button) return heldInfo();
          const mods = keys.filter((k) => MAC_MODS[k]);
          const plain = keys.filter((k) => !MAC_MODS[k]);
          // Модификаторы и левая — cliclick (их он держит), остальное — CoreGraphics.
          if (mods.length || button === "left") await click(...(mods.length ? [`kd:${mods.map((k) => MAC_MODS[k]).join(",")}`] : []), ...(button === "left" ? ["dd:."] : []));
          const ev = [...plain.map((k) => ({ t: "key", code: MAC_KEYCODES[k], down: true })), ...(button && button !== "left" ? [{ t: "mouse", type: MAC_BUTTONS[button][0], button: MAC_BUTTONS[button][2] }] : [])];
          if (ev.length) await events(ev);
          mods.forEach((k) => keysHeld.set(k, { mod: MAC_MODS[k] }));
          plain.forEach((k) => keysHeld.set(k, { code: MAC_KEYCODES[k] }));
          if (button) buttonsHeld.add(button);
          return heldInfo();
        }
        case "up": return op.all ? release() : release([].concat(op.keys ?? []).map((k) => normKey(k)), op.button ? [op.button] : []);
        case "moveBy": {
          needAccess();
          // Относительные координаты cliclick (+dx,-dy); с зажатой левой — перетаскивание.
          const verb = buttonsHeld.has("left") ? "dm" : "m";
          const list = pairs(op.steps).map(([dx, dy]) => `${verb}:${signed(dx)},${signed(dy)}`);
          await (op.stepMs > 0 ? click("-w", String(op.stepMs), ...list) : click(...list));
          return {};
        }
        case "move": await act(op, [`m:${op.x},${op.y}`]); return {};
        case "click": await act(op, [`${op.button === "right" ? "rc" : op.count > 1 ? "dc" : "c"}:${op.x},${op.y}`]); return {};
        case "drag": await act(op, [`dd:${op.x},${op.y}`, ...pairs(op.dragPath).map(([px, py]) => `dm:${px},${py}`), `dm:${op.toX},${op.toY}`, `du:${op.toX},${op.toY}`]); return {};
        case "scroll": {
          // Мышь к точке — cliclick, щелчки колеса — CoreGraphics (вниз — отрицательные).
          await act({ ...op, mods: [] }, [`m:${op.x},${op.y}`]);
          const flags = (op.mods ?? []).reduce((sum, m) => sum + (MAC_FLAGS[MAC_MODS[m]] ?? 0), 0);
          const step = op.clicks > 0 ? -1 : 1;
          await events(Array.from({ length: Math.abs(op.clicks) }, () => ({ t: "scroll", dy: step, dx: 0, ...(flags ? { flags } : {}) })));
          return {};
        }
        case "type": needAccess(); await click(`t:${Buffer.from(op.text, "base64").toString("utf8")}`); return {};
        case "keys": needAccess(); await click(...macKeys(op.keys)); return {};
        default: throw new Error(`неизвестная команда: ${op.op}`);
      }
    },
    close() { if (keysHeld.size || buttonsHeld.size) release().catch((error) => warn(`зажатое не отпущено: ${error.message}`)); },
  };
}
