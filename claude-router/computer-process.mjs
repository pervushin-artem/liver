// Управление компьютером: драйвер-процесс (строки JSON на stdin и stdout) и запуск программы
// (computer.mjs — сессия управления; драйвер Windows — computer-win.ps1).
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке
import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";

import { STOPPED_TEXT } from "./computer-defs.mjs";
import { helperProcess } from "./computer-helper.mjs";
import { heldFrom, heldText } from "./computer-input.mjs";

const CLOSED_TEXT = "управление компьютером закрыто";

// Сбой «отпустить всё» не молчит: иначе зажатый агентом модификатор остался бы у владельца без
// следа. В stderr — stdout у MCP-процесса занят протоколом.
export const warnDefault = (text) => console.error(`[компьютер] ${text}`);

/**
 * Драйвер-процесс: команды строками JSON на stdin, ответы — строками JSON на stdout.
 * Поднимается при первой команде, после простоя закрывается и поднимается снова
 * (computer-helper.mjs); перед закрытием сам подтверждает командой rest, что работа кончилась.
 *
 * Что процесс помнит, а новый обязан узнать (первыми строками, до команд):
 * - остановка владельцем (Ctrl+Esc) — stop: держится до resume, сколько бы процессов ни сменилось;
 * - зажатое упавшим — unstick: каждый ответ сообщает, что зажато (heldKeys, heldButtons);
 *   состояние клавиш в Windows общее, а не принадлежит процессу. Сам процесс отпускает всё при
 *   выходе (конец stdin — поэтому close() даёт ему выйти самому, а не убивает сразу). Упал или
 *   убит с зажатым, в том числе при close(), — ради unstick поднимается ещё один, один раз; не
 *   ответил и он — строка в журнал, и unstick получит следующий, поднятый командой.
 *
 * foreground — помощник отвечает на команду foreground (окно в фокусе и уровни целостности,
 * computer-win.ps1): createComputer спрашивает её перед вводом.
 */
export function processDriver(command, { env = process.env, killAfterMs = 3000, answerMs = 60_000, restMs, timers, warn = warnDefault, foreground = false } = {}) {
  let nextId = 1;
  let held = { keys: [], buttons: [] };
  let stuck = null; // зажатое упавшим процессом — пока новый не ответил, что отпустил
  let stopped = false; // владелец забрал управление
  let stderr = "";
  const waiting = new Map(); // номер → { child (null — ещё не отправлена), resolve, reject }
  // События помощника без запроса ({"event":"STOPPED"} — владелец нажал Ctrl+Esc).
  const listeners = new Set();
  const fail = (me, message) => { for (const w of [...waiting.values()]) if (w.child === me) w.reject(new Error(message)); };
  const write = (me, op, id) => me.stdin.write(`${JSON.stringify({ ...op, id })}\n`);

  const helper = helperProcess({
    restMs, killAfterMs, timers,
    start() {
      const [bin, ...args] = command;
      const me = spawn(bin, args, { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      stderr = "";
      me.stderr.on("data", (d) => { stderr = (stderr + d).slice(-2000); });
      me.stdin.on("error", () => {});
      createInterface({ input: me.stdout }).on("line", onLine);
      if (stopped) write(me, { op: "stop" }, nextId++);
      if (stuck) unstick(me);
      return me;
    },
    // Конец stdin — процесс отпускает зажатое и выходит сам.
    leave(me) { me.stdin.end(); },
    lost(me, { error, planned, clean }) {
      fail(me, error ? `управление компьютером не запустилось: ${error.message}` : `управление компьютером остановилось${stderr.trim() ? `: ${stderr.trim().split("\n").pop()}` : ""}`);
      if (!me && stuck) notReleased(error);
      // Вышел сам по концу stdin: всё присланное, и unstick, исполнил, а своё зажатое отпустил.
      if (planned && clean) stuck = null;
      const left = held;
      held = { keys: [], buttons: [] };
      if ((planned && clean) || !(left.keys.length || left.buttons.length)) return false;
      const first = !stuck;
      stuck = { keys: [...new Set([...(stuck?.keys ?? []), ...left.keys])], buttons: [...new Set([...(stuck?.buttons ?? []), ...left.buttons])] };
      if (!first) notReleased(new Error("помощник упал снова"));
      return first;
    },
    // Ответ помощника, а не расчёт по часам: плашка погашена, ввод у человека, ничего не зажато.
    async mayRest(me) { return waiting.size === 0 && (await request({ op: "rest" }, me)).rest === true; },
  });

  const notReleased = (error) => warn(`зажатое не отпущено (${heldText(stuck.keys, stuck.buttons)}): ${error.message}`);
  function unstick(me) {
    request({ op: "unstick", ...stuck }, me).then(() => { stuck = null; }, (error) => {
      if (!stuck) return;
      notReleased(error);
      // Ответил отказом — повтор того же не поможет; пропал без ответа — попробует следующий.
      if (error.answered) stuck = null;
    });
  }

  function onLine(line) {
    let msg;
    try { msg = JSON.parse(line.replace(/^\uFEFF/, "")); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.event === "STOPPED" || msg.error === "STOPPED" || msg.error === "HUMAN" || msg.stopped === true) stopped = true;
    if (typeof msg.event === "string" && msg.id === undefined) {
      for (const fn of listeners) { try { fn(msg); } catch { /* слушатель сам разберётся */ } }
      return;
    }
    held = heldFrom(msg) ?? held;
    const w = waiting.get(msg.id);
    if (!w) return;
    const refuse = (text, marks = {}) => w.reject(Object.assign(new Error(text), { answered: true, ...marks }));
    if (msg.ok) w.resolve(msg);
    else if (msg.error === "HUMAN" || msg.error === "STOPPED") refuse(STOPPED_TEXT, { stopped: true });
    // Windows не дала поставить курсор: почему — объясняет createComputer (окно в фокусе).
    else if (msg.error === "NOPLACE") refuse("Windows не дала поставить курсор в точку", { noPlace: true });
    else refuse(msg.error || "ошибка управления компьютером");
  }

  /** Команда помощнику; me — только этому процессу и не в счёт обращений (rest, unstick). */
  function request(op, me = null) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      if (!me && helper.closed()) { reject(new Error(CLOSED_TEXT)); return; }
      let cancel = () => {};
      const settle = (fn) => (value) => { waiting.delete(id); clearTimeout(timer); cancel(); fn(value); };
      // Срок вышел — команда, не дождавшаяся процесса, снята: исполниться позже она не должна.
      const timer = setTimeout(() => w.reject(new Error(`компьютер не ответил за ${Math.round(answerMs / 1000)} с`)), answerMs);
      const w = { child: null, resolve: settle(resolve), reject: settle(reject) };
      const send = (to) => { w.child = to; write(to, op, id); };
      waiting.set(id, w);
      try { if (me) send(me); else cancel = helper.use(send); } catch (error) { w.reject(error); }
    });
  }

  return {
    reportsForeground: foreground,
    call(op) {
      if (op.op === "resume") stopped = false;
      return request(op);
    },
    /** Слушать события помощника (владелец забрал управление): fn({ event }). */
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    /** Не закрывать помощника от простоя, пока fn() — true. */
    keepWhile: helper.keepWhile,
    /** Номер процесса помощника или null — сейчас не поднят. */
    pid: () => helper.current()?.pid ?? null,
    close() {
      // Зажатое упавшим так и не отпущено, а процесса нет — последняя попытка: unstick и выход.
      if (stuck && !helper.closed()) { try { helper.raise(); } catch (error) { notReleased(error); } }
      helper.close();
      fail(null, CLOSED_TEXT);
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
