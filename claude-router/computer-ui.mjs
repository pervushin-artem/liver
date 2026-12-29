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

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Плашка, свечение и курсор агента на macOS и Linux: процесс Electron программы Liver
 * (computer-overlay.mjs). Нет Electron (копия из git без desktop/node_modules) — null, и
 * остаётся уведомление. Процесс поднимается при первом show и живёт до close.
 */
export function overlayProcess({ env = process.env, electron = electronBinary(join(here, "..", "desktop")), exists = existsSync, spawnImpl = spawn, texts = uiTexts(env, undefined, { moveHint: true }) } = {}) {
  if (!electron || !exists(electron)) return null;
  let child = null;
  let shown = false;
  let stopHandler = () => {};
  let goneHandler = () => {};
  let nextId = 1;
  let ready = false;
  let failed = false;
  // Удалось ли плашке занять Ctrl+Esc (ответ ready); null — ещё не знаем.
  let shortcut = null;
  const readyWaiters = new Set();
  const settleReady = () => { for (const done of readyWaiters) done(); readyWaiters.clear(); };
  const waiting = new Map();
  const start = () => {
    if (child) return child;
    const { ELECTRON_RUN_AS_NODE: _drop, ...clean } = env;
    // Канал Node, а не stdin: у Electron на Windows stdin закрыт с самого начала.
    child = spawnImpl(electron, [join(here, "computer-overlay.mjs")], { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true, env: { ...clean, LIVER_COMPUTER_UI: JSON.stringify(texts) } });
    const mine = child;
    const gone = () => {
      if (!ready) failed = true;
      const was = child === mine;
      if (was) { child = null; shown = false; ready = false; shortcut = null; }
      for (const done of waiting.values()) done(); waiting.clear();
      settleReady();
      if (was) { try { goneHandler(); } catch { /* слушатель сам разберётся */ } }
    };
    child.on?.("error", gone);
    child.on?.("exit", gone);
    child.on?.("message", (m) => {
      if (!m || typeof m !== "object") return;
      if (m.ready) { ready = true; shortcut = m.shortcut === true; settleReady(); }
      if (m.event === "stop") { shown = false; stopHandler(); }
      if (m.ack !== undefined) { waiting.get(m.ack)?.(); waiting.delete(m.ack); }
    });
    return child;
  };
  const send = (message) => { try { if (child?.connected !== false) child?.send?.(message, () => {}); } catch { /* процесс ушёл */ } };
  return {
    show() { start(); shown = true; send({ cmd: "show" }); },
    hide() { if (!child || !shown) return; shown = false; send({ cmd: "hide" }); },
    point(x, y) { if (child) send({ cmd: "point", x, y }); },
    visible: () => shown && Boolean(child),
    failed: () => failed,
    hideForCapture() {
      if (!child) return Promise.resolve();
      const id = nextId++;
      return new Promise((done) => {
        const timer = setTimeout(() => { waiting.delete(id); done(); }, 1500);
        waiting.set(id, () => { clearTimeout(timer); done(); });
        send({ cmd: "hide", id });
      });
    },
    onStop(handler) { stopHandler = handler; },
    /** Процесс плашки ушёл (упал, закрыт системой). */
    onGone(handler) { goneHandler = handler; },
    /** Подсказка плашки под режим резерва: mouse — только Ctrl+Esc. */
    mode(mouse) { if (child) send({ cmd: "mode", mouse: Boolean(mouse) }); },
    /**
     * Есть ли у владельца Ctrl+Esc: плашка поднята, готова и заняла сочетание. Ждёт ready до
     * timeoutMs. → null — да; иначе причина: "start" (плашка не поднялась), "shortcut" (Ctrl+Esc
     * занят системой или недоступен).
     */
    async stopKey(timeoutMs = 5000) {
      start();
      if (!ready && child) await new Promise((done) => { const timer = setTimeout(done, timeoutMs); readyWaiters.add(() => { clearTimeout(timer); done(); }); });
      if (!ready || !child) return "start";
      return shortcut ? null : "shortcut";
    },
    close() { const c = child; child = null; shown = false; ready = false; shortcut = null; try { c?.disconnect?.(); } catch { /* нет */ } try { c?.kill(); } catch { /* вышел */ } },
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
