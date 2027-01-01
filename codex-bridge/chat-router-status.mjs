// «Сессия на чат» у моста Codex для панели (docs/CODEX.md, «Сессия на чат»): статус чатов в том же
// формате, что у роутера чатов Claude.
//
// - state/router/status.json — pid моста, чаты и их состояния. Его читают служба
//   (console-core/service/fleet.mjs, activityOf), супервизор Windows (panel/launch-all.ps1,
//   Read-ChatRouterStatus) и веб (console-core/chat-transcript.mjs, routerChats): у Claude и у
//   движков под мостом Codex один формат, путь — routerStatusPath таблицы движков. Пишется при
//   изменении и не реже раза в 10 с: по свежести файла панель отличает живой мост от зависшего.
// Команды панели чатам — console-core/chat-controls.mjs.

import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "../console-core/fsutil.mjs";
import { isChatKey } from "../console-core/telegram-gate.mjs";

export const STATUS_REFRESH_MS = 10_000;

/** Файл статуса: <state>/router/status.json (routerStatusPath для движков под мостом Codex). */
export const chatStatusFile = (stateDir) => join(stateDir, "router", "status.json");

/**
 * Состояние одного чата по его слоту — код console-core/agent-states.json. slot — { key, threadId, activeTurn, blocked, limit };
 * helpers — ход закончен, но работают помощники (helper-threads.mjs); queued — сколько сообщений чата ждёт; paused — пауза петли ботов; limitOn — лимит подписки
 * ещё действует.
 */
export function chatState({ slot, queued = 0, paused = false, limitOn = false, helpers = false }) {
  if (slot?.blocked) return "isolation-blocked";
  if (paused) return "loop-paused";
  if (slot?.activeTurn) return "working";
  if (limitOn) return "limit";
  if (helpers) return "working";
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
