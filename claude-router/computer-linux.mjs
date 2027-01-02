// Управление компьютером на Linux (X11): xdotool и ImageMagick (computer.mjs — сессия управления).
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { TYPE_CHUNK } from "./computer-defs.mjs";
import { normKey, pairs } from "./computer-input.mjs";
import { run, warnDefault } from "./computer-process.mjs";

// --- Linux (X11): xdotool и ImageMagick ----------------------------------------------
export const WAYLAND_TEXT = "сеанс Wayland: управлять компьютером можно только в сеансе X11. Попроси владельца на экране входа выбрать сеанс «на Xorg» (значок шестерёнки у кнопки входа) и войти заново";

// Переменные графического сеанса. Панель, поднятая автозапуском systemd до входа в рабочий
// стол, их не знает — их знает менеджер служб пользователя (рабочий стол кладёт их туда).
const SESSION_VARS = ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_SESSION_TYPE", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"];
export function graphicalEnv(env = process.env, read = () => execFileSync("systemctl", ["--user", "show-environment"], { encoding: "utf8", timeout: 5000, windowsHide: true })) {
  if (env.DISPLAY || env.WAYLAND_DISPLAY) return env;
  let text = "";
  try { text = read(); } catch { return env; }
  const found = Object.fromEntries(text.split("\n").map((line) => /^([A-Z_]+)=(.*)$/.exec(line.trim())).filter((m) => m && SESSION_VARS.includes(m[1]) && !env[m[1]]).map((m) => [m[1], m[2]]));
  return Object.keys(found).length ? { ...env, ...found } : env;
}
const X_KEYS = { enter: "Return", return: "Return", esc: "Escape", escape: "Escape", tab: "Tab", space: "space", backspace: "BackSpace",
  delete: "Delete", del: "Delete", insert: "Insert", home: "Home", end: "End", pageup: "Prior", pagedown: "Next",
  left: "Left", right: "Right", up: "Up", down: "Down", ctrl: "ctrl", control: "ctrl", shift: "shift", alt: "alt", win: "super", cmd: "super", super: "super", menu: "Menu", printscreen: "Print", capslock: "Caps_Lock" };

export function xKey(name) {
  const n = String(name).trim().toLowerCase();
  if (X_KEYS[n]) return X_KEYS[n];
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(n)) return n.toUpperCase();
  if (/^[a-z0-9]$/.test(n)) return n;
  throw new Error(`неизвестная клавиша: ${name}`);
}

const X_MODS = { shift: "shift", ctrl: "ctrl", alt: "alt", win: "super" };

/**
 * Стрелка курсора для ImageMagick на снимке Linux: import курсор не снимает. Точка — в
 * пикселях вырезанной области; курсор вне её — ничего не рисуем. Белая с чёрной обводкой,
 * как обычный курсор, остриём в точке.
 */
export function cursorArrowArgs(px, py, w, h) {
  if (!Number.isFinite(px) || !Number.isFinite(py) || px < 0 || py < 0 || px >= w || py >= h) return [];
  const shape = [[0, 0], [0, 17], [4, 13], [7, 20], [10, 19], [7, 12], [12, 12]];
  const points = shape.map(([dx, dy]) => `${Math.round(px) + dx},${Math.round(py) + dy}`).join(" ");
  return ["-fill", "white", "-stroke", "black", "-strokewidth", "1", "-draw", `polygon ${points}`];
}

export function linuxDriver({ env = process.env, exec = run, readComm = (pid) => readFileSync(`/proc/${pid}/comm`, "utf8"), warn = warnDefault } = {}) {
  const x = (...args) => exec("xdotool", args);
  const appOf = async (id) => {
    try {
      const pid = Number((await x("getwindowpid", id)).trim());
      return pid > 0 ? String(readComm(pid)).trim() : "";
    } catch { return ""; } // у окна нет _NET_WM_PID
  };
  // Один вызов xdotool на действие: зажать клавиши, провести мышь по пути, действие, отпустить.
  const glide = (path, stepMs) => pairs(path).flatMap(([px, py]) => ["mousemove", String(px), String(py), "sleep", (stepMs / 1000).toFixed(3)]);
  const held = (op) => (op.mods?.length ? op.mods.map((m) => X_MODS[m]).join("+") : null);
  const withMods = (op, middle) => { const m = held(op); return m ? ["keydown", m, ...middle, "keyup", m] : middle; };
  const button = { left: 1, middle: 2, right: 3 };
  // Зажатое computer_hold: имя → keysym; кнопки. Состояние держит X-сервер, поэтому отпускать
  // при любом конце работы (release, остановка, закрытие) — здесь.
  const keysHeld = new Map();
  const buttonsHeld = new Set();
  const heldInfo = () => ({ heldKeys: [...keysHeld.keys()], heldButtons: [...buttonsHeld] });
  // Отпускать в обратном порядке: сначала последнюю нажатую.
  const upArgs = (keys, buttons) => [...[...keys].reverse().flatMap((k) => ["keyup", keysHeld.get(k)]), ...buttons.flatMap((b) => ["mouseup", String(button[b])])];
  const release = async (keys = [...keysHeld.keys()], buttons = [...buttonsHeld]) => {
    keys = keys.filter((k) => keysHeld.has(k));
    buttons = buttons.filter((b) => buttonsHeld.has(b));
    if (!keys.length && !buttons.length) return heldInfo();
    const args = upArgs(keys, buttons);
    keys.forEach((k) => keysHeld.delete(k));
    buttons.forEach((b) => buttonsHeld.delete(b));
    await x(...args);
    return heldInfo();
  };
  return {
    async call(op) {
      // Wayland с XWayland тоже ставит DISPLAY, но xdotool и import видят там только окна
      // X11: снимок выйдет чёрным, клики мимо. Честный отказ.
      if (env.XDG_SESSION_TYPE === "wayland" || (env.WAYLAND_DISPLAY && !env.DISPLAY)) throw new Error(WAYLAND_TEXT);
      if (!env.DISPLAY) throw new Error("управление компьютером здесь недоступно: у этого компьютера нет экрана (нет графического сеанса, DISPLAY). Повторять не нужно");
      switch (op.op) {
        case "screens": {
          const [w, h] = (await x("getdisplaygeometry")).trim().split(/\s+/).map(Number);
          const loc = Object.fromEntries((await x("getmouselocation", "--shell")).trim().split("\n").map((l) => l.split("=")));
          return { screens: [{ x: 0, y: 0, w, h, primary: true }], cx: Number(loc.X), cy: Number(loc.Y) };
        }
        case "screenshot": {
          let arrow = [];
          if (op.cursor !== false) {
            const loc = Object.fromEntries((await x("getmouselocation", "--shell")).trim().split("\n").map((l) => l.split("=")));
            arrow = cursorArrowArgs(Number(loc.X) - op.x, Number(loc.Y) - op.y, op.w, op.h);
          }
          await exec("import", ["-window", "root", "-crop", `${op.w}x${op.h}+${op.x}+${op.y}`, "+repage", ...arrow, "-resize", `${op.ow}x${op.oh}!`, op.path]);
          return { ow: op.ow, oh: op.oh };
        }
        case "windows": {
          const ids = (await x("search", "--onlyvisible", "--name", ".").catch(() => "")).split(/\s+/).filter(Boolean).slice(0, 60);
          const windows = [];
          for (const id of ids) {
            try {
              const g = Object.fromEntries((await x("getwindowgeometry", "--shell", id)).trim().split("\n").map((l) => l.split("=")));
              const w = Number(g.WIDTH), h = Number(g.HEIGHT);
              if (!(w >= 50 && h >= 30)) continue;
              const title = (await x("getwindowname", id)).trim();
              // Программа окна, как на Windows и Mac: по номеру процесса окна (/proc/<pid>/comm).
              if (title) windows.push({ id, title, app: await appOf(id), x: Number(g.X), y: Number(g.Y), w, h });
            } catch { /* окно закрылось между вызовами */ }
            if (windows.length >= 40) break;
          }
          return { windows };
        }
        case "resume": return {};
        case "release": return release();
        case "down": {
          const keys = [].concat(op.keys ?? []).map((k) => normKey(k)).filter((k) => !keysHeld.has(k));
          const syms = keys.map(xKey); // неизвестная клавиша — ошибка до нажатия чего-либо
          const b = op.button && !buttonsHeld.has(op.button) ? op.button : null;
          if (op.button && !button[op.button]) throw new Error(`неизвестная кнопка: ${op.button}`);
          if (!keys.length && !b) return heldInfo();
          await x(...syms.flatMap((s) => ["keydown", s]), ...(b ? ["mousedown", String(button[b])] : []));
          keys.forEach((k, i) => keysHeld.set(k, syms[i]));
          if (b) buttonsHeld.add(b);
          return heldInfo();
        }
        case "up": return op.all ? release() : release([].concat(op.keys ?? []).map((k) => normKey(k)), op.button ? [op.button] : []);
        case "moveBy": {
          const steps = pairs(op.steps);
          const wait = op.stepMs > 0 ? ["sleep", (op.stepMs / 1000).toFixed(3)] : [];
          await x(...steps.flatMap(([dx, dy], i) => ["mousemove_relative", "--", String(dx), String(dy), ...(i < steps.length - 1 ? wait : [])]));
          return {};
        }
        case "move": await x(...withMods(op, [...glide(op.path, op.stepMs), "mousemove", String(op.x), String(op.y)])); return {};
        case "click": await x(...withMods(op, [...glide(op.path, op.stepMs), "mousemove", String(op.x), String(op.y), "click", "--repeat", String(op.count), String(button[op.button] ?? 1)])); return {};
        case "drag": {
          const along = op.dragPath ? glide(op.dragPath, op.stepMs) : ["mousemove", "--sync", String(op.toX), String(op.toY)];
          await x(...withMods(op, [...glide(op.path, op.stepMs), "mousemove", String(op.x), String(op.y), "mousedown", "1", ...along, "mousemove", String(op.toX), String(op.toY), "mouseup", "1"]));
          return {};
        }
        case "scroll": await x(...withMods(op, [...glide(op.path, op.stepMs), "mousemove", String(op.x), String(op.y), "click", "--repeat", String(Math.abs(op.clicks)), op.clicks > 0 ? "5" : "4"])); return {};
        case "type": {
          // Кусками: 5000 знаков по 12 мс — минута, больше предела одного вызова (30 с).
          const chars = [...Buffer.from(op.text, "base64").toString("utf8")];
          for (let i = 0; i < chars.length; i += TYPE_CHUNK) await x("type", "--delay", "12", "--", chars.slice(i, i + TYPE_CHUNK).join(""));
          return {};
        }
        case "keys": await x("key", "--", op.keys.map(xKey).join("+")); return {};
        default: throw new Error(`неизвестная команда: ${op.op}`);
      }
    },
    // Сессия кончилась — отпустить зажатое (xdotool запускается сразу, ждать ответа не нужно).
    close() { if (env.DISPLAY && (keysHeld.size || buttonsHeld.size)) release().catch((error) => warn(`зажатое не отпущено: ${error.message}`)); },
  };
}
