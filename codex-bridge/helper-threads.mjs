// Помощники агента Codex (подчинённые потоки): работают ли они, когда его собственный ход уже кончился.
//
// app-server ведёт помощника отдельным потоком: thread/started приносит его с parentThreadId, дальше идут те же
// события ходов, что у самого агента, со своим threadId. Помощники живут внутри app-server, дочерних
// процессов моста от них не прибавляется, и без этого учёта агент, раздавший работу, выглядел бы
// свободным: службы усыпили бы его, а мост выгрузил бы поток чата вместе с помощниками.
//
// Связь «помощник → кто позвал» дают только его рождение (thread/started) и вызов, который его создал. Прочие
// вести о работе помощников называют и поток самого агента: помощник пишет ему сообщение (send_message), и
// получатель в них — агент. Поток, который мост ведёт сам (isOwn), помощником не бывает, что бы о нём ни пришло.
//
// Помощник работает от turn/started до turn/completed своего потока. Молчащий дольше helperQuietMinutes
// (console-core/supervisor-policy.json) — завис или брошен, и агента не держит. Помощников Claude узнаёт
// console-core/session-helpers.mjs.

import { HELPER_QUIET_MS } from "../console-core/session-helpers.mjs";

/** Связей «помощник → кто позвал» помнится не больше: мост живёт неделями. */
const KEEP = 1000;
const CHECK_MS = 60_000;

/** isOwn(поток) — его ведёт сам мост: поток чата. onChange() — помощник начал или кончил работать: пора записать состояние. */
export function createHelperThreads({ isOwn = () => false, now = Date.now, onChange = () => {}, every = setInterval, clear = clearInterval } = {}) {
  const parents = new Map(); // поток помощника → поток, который его позвал
  const running = new Map(); // поток помощника с идущим ходом → время последнего события
  let timer = null;

  /** Поток и все, кто его позвал, — до потока агента; последний — сам агент. */
  function ancestors(id) {
    const line = new Set([id]);
    while (parents.has(id) && !isOwn(id)) line.add(id = parents.get(id));
    return line;
  }

  function adopt(child, parent) {
    if (!child || !parent || parents.has(child) || isOwn(child) || ancestors(parent).has(child)) return;
    if (parents.size >= KEEP) for (const id of parents.keys()) { if (!running.has(id)) { parents.delete(id); break; } }
    parents.set(child, parent);
  }

  function changed() {
    if (running.size && !timer) { timer = every(expire, CHECK_MS); timer?.unref?.(); }
    if (!running.size && timer) { clear(timer); timer = null; }
    onChange();
  }

  /** Замолчавшие — не работают: события об этом не будет. */
  function expire() {
    const quiet = [...running].filter(([, at]) => now() - at >= HELPER_QUIET_MS);
    for (const [id] of quiet) running.delete(id);
    if (quiet.length) changed();
  }

  /** Помощник ли поток. Поток чата мост узнаёт и позже связи (ответ thread/start): тогда связь была ошибкой. */
  function isHelper(id) {
    if (!parents.has(id)) return false;
    if (!isOwn(id)) return true;
    parents.delete(id);
    if (running.delete(id)) changed();
    return false;
  }

  return {
    /** Уведомление app-server. true — оно от помощника, а не от хода самого агента. */
    note({ method, params }) {
      if (method === "thread/started") { adopt(params?.thread?.id, params?.thread?.parentThreadId); return isHelper(params?.thread?.id); }
      const item = params?.item;
      if (item?.type === "collabAgentToolCall" && item.tool === "spawnAgent") for (const id of item.receiverThreadIds ?? []) adopt(id, item.senderThreadId ?? params.threadId);
      if (item?.type === "subAgentActivity" && item.kind === "started") adopt(item.agentThreadId, params.threadId);
      const id = params?.threadId;
      if (!isHelper(id)) return false;
      if (method === "turn/completed" || method === "thread/closed") { if (running.delete(id)) changed(); }
      else if (method === "turn/started") { const fresh = !running.has(id); running.set(id, now()); if (fresh) changed(); }
      else if (running.has(id)) running.set(id, now());
      return true;
    },
    /** Работает ли хоть один помощник. */
    any: () => running.size > 0,
    /** Работают ли помощники потока threadId (их помощники — тоже его). */
    working(threadId) { return Boolean(threadId) && [...running.keys()].some((id) => id !== threadId && ancestors(id).has(threadId)); },
    /** app-server завершился: помощники — вместе с ним. */
    clear() { parents.clear(); if (running.size) { running.clear(); changed(); } },
  };
}
