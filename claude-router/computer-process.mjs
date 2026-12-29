// Управление компьютером: драйвер-процесс (строки JSON на stdin и stdout) и запуск программы
// (computer.mjs — сессия управления; драйвер Windows — computer-win.ps1).
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке
import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";

import { STOPPED_TEXT } from "./computer-defs.mjs";
import { heldFrom, heldText } from "./computer-input.mjs";

/**
 * Драйвер-процесс: команды строками JSON на stdin, ответы — строками JSON на stdout.
 * Зажатые клавиши: каждый ответ сообщает, что зажато (heldKeys, heldButtons). Процесс сам
 * отпускает всё при выходе (конец stdin — поэтому close() даёт ему выйти самому, а не
 * убивает сразу). Упал с зажатым — новый процесс отпускает те же клавиши (unstick): их
 * состояние в Windows общее, а не принадлежит процессу.
 */
// Сбой «отпустить всё» не молчит: иначе зажатый агентом модификатор остался бы у владельца без
// следа. В stderr — stdout у MCP-процесса занят протоколом.
export const warnDefault = (text) => console.error(`[компьютер] ${text}`);

/**
 * foreground — помощник отвечает на команду foreground (окно в фокусе и уровни целостности,
 * computer-win.ps1): createComputer спрашивает её перед вводом.
 */
export function processDriver(command, { env = process.env, killAfterMs = 3000, warn = warnDefault, foreground = false } = {}) {
  let child = null;
  let nextId = 1;
  let held = { keys: [], buttons: [] };
  const waiting = new Map();
  // События помощника без запроса ({"event":"STOPPED"} — владелец нажал Ctrl+Esc).
  const listeners = new Set();
  const fail = (message) => { for (const w of waiting.values()) w.reject(new Error(message)); waiting.clear(); };
  const start = () => {
    const [bin, ...args] = command;
    const me = spawn(bin, args, { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    child = me;
    let stderr = "";
    me.stderr.on("data", (d) => { stderr = (stderr + d).slice(-2000); });
    me.stdin.on("error", () => {});
    me.on("error", (error) => { if (child === me) child = null; fail(`управление компьютером не запустилось: ${error.message}`); });
    me.on("exit", () => {
      if (child !== me) return;
      child = null;
      fail(`управление компьютером остановилось${stderr.trim() ? `: ${stderr.trim().split("\n").pop()}` : ""}`);
      if (held.keys.length || held.buttons.length) {
        const stuck = held;
        held = { keys: [], buttons: [] };
        try { start(); child.stdin.write(`${JSON.stringify({ op: "unstick", keys: stuck.keys, buttons: stuck.buttons, id: nextId++ })}\n`); } catch (error) { warn(`зажатое не отпущено (${heldText(stuck.keys, stuck.buttons)}): ${error.message}`); }
      }
    });
    createInterface({ input: me.stdout }).on("line", (line) => {
      let msg;
      try { msg = JSON.parse(line.replace(/^\uFEFF/, "")); } catch { return; }
      if (msg && typeof msg.event === "string" && msg.id === undefined) {
        for (const fn of listeners) { try { fn(msg); } catch { /* слушатель сам разберётся */ } }
        return;
      }
      held = heldFrom(msg) ?? held;
      const w = waiting.get(msg.id);
      if (!w) return;
      waiting.delete(msg.id);
      if (msg.ok) w.resolve(msg);
      else if (msg.error === "HUMAN" || msg.error === "STOPPED") w.reject(Object.assign(new Error(STOPPED_TEXT), { stopped: true }));
      // Windows не дала поставить курсор: почему — объясняет createComputer (окно в фокусе).
      else if (msg.error === "NOPLACE") w.reject(Object.assign(new Error("Windows не дала поставить курсор в точку"), { noPlace: true }));
      else w.reject(new Error(msg.error || "ошибка управления компьютером"));
    });
  };
  return {
    reportsForeground: foreground,
    call(op) {
      if (!child) start();
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { waiting.delete(id); reject(new Error("компьютер не ответил за 60 с")); }, 60_000);
        waiting.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
        child.stdin.write(`${JSON.stringify({ ...op, id })}\n`);
      });
    },
    /** Слушать события помощника (владелец забрал управление): fn({ event }). */
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    close() {
      const me = child;
      child = null;
      if (!me) return;
      // Конец stdin — процесс отпускает зажатое и выходит сам; не вышел — убить.
      try { me.stdin.end(); } catch { /* уже нет */ }
      const timer = setTimeout(() => { try { me.kill(); } catch { /* уже нет */ } }, killAfterMs);
      timer.unref?.();
      me.once("exit", () => clearTimeout(timer));
    },
  };
}

export function run(bin, args, { input, env } = {}) {
  return new Promise((resolve, reject) => {
    const p = execFile(bin, args, { windowsHide: true, timeout: 30_000, maxBuffer: 4 * 1024 * 1024, ...(env ? { env } : {}) }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(error.code === "ENOENT" ? `нет программы ${bin}` : `${bin}: ${String(stderr || error.message).trim().split("\n").pop()}`));
      } else resolve(String(stdout));
    });
    if (input !== undefined) p.stdin.end(input);
  });
}
