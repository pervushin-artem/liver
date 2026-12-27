// «Сессия на чат» у моста Codex для панели (docs/CODEX.md, «Сессия на чат»): статус чатов в том же
// формате, что у роутера чатов Claude, и команды панели чатам.
//
// - state/router/status.json — pid моста, чаты и их состояния. Его читают служба
//   (console-core/service/fleet.mjs, activityOf), супервизор Windows (panel/launch-all.ps1,
//   Read-ChatRouterStatus) и веб (console-core/chat-transcript.mjs, routerChats): у Claude и у
//   движков под мостом Codex один формат, путь — routerStatusPath таблицы движков. Пишется при
//   изменении и не реже раза в 10 с: по свежести файла панель отличает живой мост от зависшего.
// - state/chats/<ключ>/control/*.json — команды панели чату (stop, restart, reset-context,
//   resume-loop): их кладут служба и супервизор (Send-ChatControl), мост забирает раз в секунду.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { stripBom, writeFileAtomic } from "../console-core/fsutil.mjs";
import { isChatKey } from "../console-core/telegram-gate.mjs";

/** Состояния чата — коды console-core/agent-states.json; порядок — от худшего к лучшему. */
export const CHAT_STATES = Object.freeze(["isolation-blocked", "loop-paused", "limit", "working", "queued", "idle", "sleeping"]);

export const STATUS_REFRESH_MS = 10_000;

/** Файл статуса: <state>/router/status.json (routerStatusPath для движков под мостом Codex). */
export const chatStatusFile = (stateDir) => join(stateDir, "router", "status.json");

/**
 * Состояние одного чата по его слоту. slot — { key, threadId, activeTurn, blocked, limit };
 * queued — сколько сообщений чата ждёт; paused — пауза петли ботов; limitOn — лимит подписки
 * ещё действует.
 */
export function chatState({ slot, queued = 0, paused = false, limitOn = false }) {
  if (slot?.blocked) return "isolation-blocked";
  if (paused) return "loop-paused";
  if (slot?.activeTurn) return "working";
  if (limitOn) return "limit";
  if (queued) return "queued";
  if (slot?.threadId) return "idle";
  return "sleeping";
}

/**
 * Писатель статуса. snapshot() → { live, maxLiveChats, chats: [...] } — что сейчас; write() пишет,
 * если изменилось или прошло STATUS_REFRESH_MS. Сбой записи — в журнал, мост работает дальше.
 */
export function createChatStatus({ stateDir, pid = process.pid, agentId = "", bot = () => "", owner = false, snapshot, log = () => {}, now = Date.now }) {
  const file = chatStatusFile(stateDir);
  let last = "";
  let lastAt = 0;
  return {
    file,
    write({ force = false } = {}) {
      try {
        const body = { pid, agentId, bot: bot(), owner: Boolean(owner), ...snapshot() };
        const text = JSON.stringify(body);
        if (!force && text === last && now() - lastAt < STATUS_REFRESH_MS) return;
        last = text;
        lastAt = now();
        mkdirSync(join(stateDir, "router"), { recursive: true });
        writeFileAtomic(file, `${JSON.stringify({ ...body, updatedAt: new Date(now()).toISOString() })}\n`);
      } catch (error) { log(`статус чатов не записан: ${error.message}`); }
    },
    /** Общий режим: статус прошлого запуска «сессии на чат» убрать, чтобы его не приняли за нынешний. */
    remove() { rmSync(file, { force: true }); },
  };
}

/** Ключи чатов на диске: state/chats/<ключ>. */
export function chatKeysOnDisk(stateDir) {
  const dir = join(stateDir, "chats");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(isChatKey).sort();
}

export const CONTROL_ACTIONS = Object.freeze(["stop", "restart", "reset-context", "resume-loop"]);

/**
 * Забрать команды панели всех чатов: [{ key, action, at }] по порядку имени файла (оно начинается
 * со времени). Файл удаляется до исполнения: повтор после сбоя хуже пропуска. Неизвестное — в журнал.
 */
export function takeChatControls(stateDir, { log = () => {} } = {}) {
  const out = [];
  for (const key of chatKeysOnDisk(stateDir)) {
    const dir = join(stateDir, "chats", key, "control");
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
      const path = join(dir, name);
      let command = null;
      try { command = JSON.parse(stripBom(readFileSync(path, "utf8"))); } catch { /* испорчен — убрать */ }
      rmSync(path, { force: true });
      if (!command || !CONTROL_ACTIONS.includes(command.action)) { log(`чат ${key}: команда панели не разобрана (${name})`); continue; }
      out.push({ key, action: command.action, at: typeof command.at === "string" ? command.at : null });
    }
  }
  return out;
}
