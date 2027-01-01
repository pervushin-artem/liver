// Управление компьютером: что видит владелец — надписи на языке панели с именем агента и
// плашка Electron на macOS и Linux (computer-overlay.mjs) (computer.mjs — сессия управления).
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { FALLBACK, readLanguage, translator } from "../console-core/i18n.mjs";
import { loadConfig } from "../console-core/config.mjs";
import { configPath } from "../console-core/paths.mjs";
import { electronBinary } from "../console-core/platform/desktop.mjs";
import { helperProcess } from "./computer-helper.mjs";

const here = dirname(fileURLToPath(import.meta.url));

/** Сколько ждать готовности плашки: окна построены, Ctrl+Esc занят (или нет). */
const OVERLAY_READY_MS = 5000;

/**
 * Плашка, свечение и курсор агента на macOS и Linux: процесс Electron программы Liver
 * (computer-overlay.mjs). Нет Electron (копия из git без desktop/node_modules) — null, и
 * остаётся уведомление. Процесс поднимается при первом обращении, погашенный закрывается после
 * простоя (computer-helper.mjs) — вместе с ним уходит и глобальное сочетание Ctrl+Esc — и
 * поднимается снова при следующем.
 */
export function overlayProcess({ env = process.env, electron = electronBinary(join(here, "..", "desktop")), exists = existsSync, spawnImpl = spawn, texts = uiTexts(env, undefined, { moveHint: true }), restMs, timers } = {}) {
  if (!electron || !exists(electron)) return null;
  let shown = false;
  let stopHandler = () => {};
  let goneHandler = () => {};
  let nextId = 1;
  let ready = false;
  let failed = false;
  // Удалось ли плашке занять Ctrl+Esc (ответ ready); null — ещё не знаем.
  let shortcut = null;
  const readyWaiters = new Set();
  const waiting = new Map();
  const settle = () => { for (const done of [...waiting.values(), ...readyWaiters]) done(); };
  const helper = helperProcess({
    restMs, timers,
    start() {
      const { ELECTRON_RUN_AS_NODE: _drop, ...clean } = env;
      // Канал Node, а не stdin: у Electron на Windows stdin закрыт с самого начала.
      const me = spawnImpl(electron, [join(here, "computer-overlay.mjs")], { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true, env: { ...clean, LIVER_COMPUTER_UI: JSON.stringify(texts) } });
      me.on("message", (m) => {
        if (!m || typeof m !== "object") return;
        const mine = me === helper.current();
        // Ctrl+Esc владельца — от любой своей плашки: и присланное перед уходом или падением не теряется.
        // Погасла только нажатая; другую погасит обработчик (hide).
        if (m.event === "stop") { if (mine) shown = false; stopHandler(); }
        // Готовность и подтверждения ушедшей к новой не относятся.
        if (!mine) return;
        if (m.ready) { ready = true; shortcut = m.shortcut === true; for (const done of [...readyWaiters]) done(); }
        if (m.ack !== undefined) waiting.get(m.ack)?.();
      });
      return me;
    },
    leave(me) {
      ready = false; shortcut = null;
      try { me.disconnect(); } catch { /* канал уже закрыт */ }
      me.kill();
    },
    lost(_me, { planned }) {
      if (planned) return; // ждущие и shown — уже о новом процессе
      if (!ready) failed = true;
      shown = false; ready = false; shortcut = null;
      settle();
      try { goneHandler(); } catch { /* слушатель сам разберётся */ }
    },
    mayRest: () => !shown && !waiting.size && !readyWaiters.size,
  });
  const send = (message) => { helper.use((me) => { try { if (me.connected !== false) me.send(message, () => {}); } catch { /* процесс ушёл */ } }); };
  /** Ждать, пока done не позовут (из waiters) или не выйдет срок. */
  const wait = (add, remove, ms) => new Promise((resolve) => {
    const done = () => { clearTimeout(timer); remove(done); resolve(); };
    const timer = setTimeout(done, ms);
    add(done);
  });
  /** Поднять и дождаться готовности. → готова ли. */
  async function raised(timeoutMs = OVERLAY_READY_MS) {
    if (helper.closed()) return false;
    helper.raise();
    if (!ready && helper.up()) await wait((done) => readyWaiters.add(done), (done) => readyWaiters.delete(done), timeoutMs);
    return ready;
  }
  return {
    show() { if (helper.closed()) return; shown = true; send({ cmd: "show" }); },
    hide() { if (!helper.up() || !shown) return; shown = false; send({ cmd: "hide" }); },
    point(x, y) { if (helper.up()) send({ cmd: "point", x, y }); },
    visible: () => shown && helper.up(),
    failed: () => failed,
    hideForCapture() {
      if (!helper.up()) return Promise.resolve();
      const id = nextId++;
      const acked = wait((done) => waiting.set(id, done), () => waiting.delete(id), 1500);
      send({ cmd: "hide", id });
      return acked;
    },
    onStop(handler) { stopHandler = handler; },
    /** Процесс плашки ушёл сам (упал, закрыт системой); закрытие от простоя — не в счёт. */
    onGone(handler) { goneHandler = handler; },
    /** Подсказка плашки под режим резерва: mouse — только Ctrl+Esc. */
    mode(mouse) { if (helper.up()) send({ cmd: "mode", mouse: Boolean(mouse) }); },
    raised,
    /**
     * Есть ли у владельца Ctrl+Esc: плашка поднята, готова и заняла сочетание. Ждёт ready до
     * timeoutMs. → null — да; иначе причина: "start" (плашка не поднялась), "shortcut" (Ctrl+Esc
     * занят системой или недоступен).
     */
    async stopKey(timeoutMs = OVERLAY_READY_MS) {
      if (!(await raised(timeoutMs))) return "start";
      return shortcut ? null : "shortcut";
    },
    /** Не закрывать плашку от простоя, пока fn() — true. */
    keepWhile: helper.keepWhile,
    /** Номер процесса плашки или null — сейчас не поднята. */
    pid: () => helper.current()?.pid ?? null,
    close() { shown = false; helper.close(); settle(); },
  };
}

const NAME_MAX = 40;

/** Какой агент управляет: его имя из реестра (как в панели), без реестра — id; вне агента — "". */
export function agentDisplayName(env = process.env, load = () => loadConfig(configPath(env))) {
  const id = String(env.AGENT_CONSOLE_AGENT_ID ?? "").trim();
  if (!id) return "";
  let name = id;
  try { name = String(load().agents.find((a) => a.id === id)?.purpose ?? "").trim() || id; } catch { /* реестр недоступен — хотя бы id */ }
  return name.length > NAME_MAX ? `${name.slice(0, NAME_MAX - 1)}…` : name;
}

/** Надписи для владельца (плашка, подпись курсора, уведомление) — на языке панели и с именем агента. */
export function uiTexts(env = process.env, name = agentDisplayName(env), { moveHint = false } = {}) {
  let lang = env.AGENT_CONSOLE_LANG;
  if (!lang) { try { lang = readLanguage(env); } catch { lang = null; } }
  const t = translator(lang ?? FALLBACK);
  if (name === undefined) name = agentDisplayName(env);
  // macOS и Linux: ввод человека не блокируется, забрать можно и мышью — так и сказано.
  const hint = t(moveHint ? "computer.ui.banner_hint_move" : "computer.ui.banner_hint");
  // Резерв "mouse": мышью водят скрипты агента — забрать управление только Ctrl+Esc.
  const hintStop = t("computer.ui.banner_hint");
  if (!name) return { agent: t("computer.ui.agent_label"), banner: t("computer.ui.banner"), hint, hintStop, taken: t("computer.ui.taken"), notice: t("computer.ui.notice") };
  return { agent: name, banner: t("computer.ui.banner_named", { name }), hint, hintStop, taken: t("computer.ui.taken_named", { name }), notice: t("computer.ui.notice_named", { name }) };
}
