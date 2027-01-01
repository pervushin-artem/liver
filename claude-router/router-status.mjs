// Статус роутера для супервизора и панели: router/status.json (router.mjs — корень сборки).
import { join } from "node:path";

import { createHelperWatch, turnGoing } from "../console-core/session-helpers.mjs";
import { claudeProjectsRoot } from "../console-core/session-state.mjs";
import { createTranscriptFinder, readTranscript } from "../console-core/transcript-activity.mjs";
import { limitActive, limitUntil } from "../console-core/usage-limit.mjs";
import { writeJson } from "./chat-store.mjs";
import { profileFor } from "./chat-profiles.mjs";

/** Зависимости — значения из объекта роутера (router.mjs). */
export function createRouterStatus(router) {
  const { store, chats, labels, loop, relay, ownerId, ownerKey, profiles, agentId, botUsername, chatRouting, log, chatOf, env } = router;

  const findTranscript = createTranscriptFinder({ projectsRoot: claudeProjectsRoot(env) });
  const helpers = createHelperWatch();
  /**
   * Занята ли живая сессия чата: идёт ход роутера; или она работает сама — ждёт фоновых помощников
   * (session-helpers.mjs) либо отвечает на их итог, а такой ход начал не роутер, и виден он только в её
   * транскрипте. Занятую не усыпляют ни чат, ни агента.
   */
  function sessionBusy(c) {
    if (!c.proc) return false;
    if (c.inTurn) return true;
    try {
      const path = findTranscript(c.sessionId);
      c.transcript = path && readTranscript(path, c.transcript);
    } catch (error) {
      if (!error.code) throw error;
      if (!c.transcript) return true; // файл или папка заняты, прежнего ответа нет: «свободна» было бы догадкой
    }
    return Boolean(c.transcript) && (turnGoing(c.transcript, { startedAt: c.startedAt }) || helpers.working(c.transcript, { startedAt: c.startedAt }));
  }

  const statusFile = join(store.routerDir, "status.json");
  function chatView(key) {
    const c = chatOf(key);
    const q = store.queued(key).length;
    // Коды — из console-core/agent-states.json: панель показывает их без перевода.
    let state = "sleeping";
    if (c.blocked) state = "isolation-blocked";
    else if (loop.paused(key)) state = "loop-paused";
    else if (relay.waiting(key)) state = "permission-wait";
    else if (c.proc && c.inTurn) state = "working";
    // Ход сессии кончился отказом «лимит подписки» (onResult) — до срока чат ответить не может.
    else if (limitActive(c.limit)) state = "limit";
    else if (sessionBusy(c)) state = "working";
    else if (c.proc) state = "idle";
    else if (q) state = "queued";
    return { key, label: labels.get(key) ?? "", profile: profileFor(key, { ownerId, profiles: profiles() }), state, pid: c.proc?.pid ?? null,
      queue: q, lastActivity: new Date(c.lastActivity).toISOString(), blocked: c.blocked, sessionId: store.sessionId(key), owner: key === ownerKey,
      limitUntil: state === "limit" ? limitUntil(c.limit) : null };
  }
  // Повреждённая очередь одного чата не должна останавливать статус всего роутера.
  // Ждущее сообщение не даёт агенту уснуть: Telegram уже считает его доставленным и будить
  // ради него не станет. Поэтому чат с отложенными сообщениями или с нечитаемой очередью —
  // «в очереди», а не «спит» и не пропуск в списке.
  function chatViews() {
    const aside = new Map();
    for (const { key } of store.listAside()) aside.set(key, (aside.get(key) ?? 0) + 1);
    return [...new Set([...store.listKeys(), ...aside.keys()])].map((key) => {
      const waiting = aside.get(key) ?? 0;
      let view;
      try { view = chatView(key); } catch {
        view = { key, label: labels.get(key) ?? "", profile: "restricted", state: "queued", pid: chats.get(key)?.proc?.pid ?? null, queue: 0, lastActivity: null, blocked: null, sessionId: null, owner: key === ownerKey };
      }
      return { ...view, queue: view.queue + waiting, state: waiting && ["sleeping", "idle"].includes(view.state) ? "queued" : view.state };
    });
  }
  // Пишется при изменении и не реже раза в 10 с: по свежести файла супервизор отличает
  // живой роутер от зависшего.
  let lastStatus = "";
  let lastStatusAt = 0;
  function writeStatus() {
    try {
      const body = { pid: process.pid, agentId, bot: botUsername, owner: Boolean(ownerId),
        live: [...chats.values()].filter((c) => c.proc).length, maxLiveChats: chatRouting.maxLiveChats, chats: chatViews() };
      const text = JSON.stringify(body);
      if (text === lastStatus && Date.now() - lastStatusAt < 10_000) return;
      lastStatus = text;
      lastStatusAt = Date.now();
      writeJson(statusFile, { ...body, updatedAt: new Date().toISOString() });
    } catch (e) { log.error(`статус не записан: ${e.message}`); }
  }

  return { statusFile, writeStatus, sessionBusy };
}
