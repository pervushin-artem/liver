// Помощники агента Codex (подчинённые потоки): работают ли они, когда его собственный ход уже кончился.
//
// app-server ведёт помощника отдельным потоком: события его ходов — те же, что у самого агента, со своим
// threadId. О рождении потока app-server не сообщает (thread/started — только ответ на thread/start и
// thread/fork). Помощники живут внутри app-server, дочерних процессов моста от них не прибавляется, и без этого
// учёта агент, раздавший работу, выглядел бы свободным: службы усыпили бы его, а мост выгрузил бы поток чата
// вместе с помощниками.
//
// Связь «помощник → кто позвал» дают записи хода (ThreadItem): вызов, который помощника создал
// (collabAgentToolCall с tool spawnAgent или subAgentActivity вида started), — от любого потока, а от потока самого
// агента (isOwn) — любое обращение к помощнику: так узнаётся и помощник, созданный до перезапуска app-server.
// Остальным записям помощника верить нельзя: он пишет и агенту (send_message), и получатель в такой записи —
// агент. Поток, который мост ведёт сам, помощником не бывает, что бы о нём ни пришло.
//
// Номер потока помощника известен, только когда вызов закончен, а ход помощника к этому времени часто уже начат.
// Поэтому ход неизвестного потока запоминается (strangers) и засчитывается, как только связь найдена; до тех пор
// его события — тоже не события хода агента: слова помощника не должны уйти в чат.
//
// Помощник работает от turn/started до turn/completed своего потока. Молчащий дольше helperQuietMinutes
// (console-core/supervisor-policy.json) — завис или брошен, и агента не держит. Помощников Claude узнаёт
// console-core/session-helpers.mjs.

import { HELPER_QUIET_MS } from "../console-core/session-helpers.mjs";

/** Связей «помощник → кто позвал» помнится не больше: мост живёт неделями. */
const KEEP = 1000;
const CHECK_MS = 60_000;
/** Ход потока кончился или поток закрыт. */
const TURN_OVER = new Set(["turn/completed", "thread/closed"]);

/** isOwn(поток) — его ведёт сам мост: поток чата. onChange() — помощник начал или кончил работать: пора записать состояние. */
export function createHelperThreads({ isOwn = () => false, now = Date.now, onChange = () => {}, every = setInterval, clear = clearInterval } = {}) {
  const parents = new Map(); // поток помощника → поток, который его позвал
  const running = new Map(); // поток помощника с идущим ходом → время последнего события
  const strangers = new Map(); // неизвестный поток с идущим ходом → время последнего события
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
    if (!strangers.has(child)) return;
    running.set(child, strangers.get(child));
    strangers.delete(child);
    changed();
  }

  /** Ход неизвестного потока: помощник ли это, станет ясно позже. false — поток самого агента или не ход. */
  function noteStranger(method, id) {
    if (!id || (method !== "turn/started" && !strangers.has(id))) return false;
    strangers.delete(id); // и снова — в конец: лишним уходит молчащий дольше всех
    if (isOwn(id)) return false;
    if (TURN_OVER.has(method)) return true;
    strangers.set(id, now());
    if (strangers.size > KEEP) strangers.delete(strangers.keys().next().value);
    return true;
  }

  /** Связь из записи хода потока threadId. */
  function adoptFrom(item, threadId) {
    if (item?.type === "collabAgentToolCall") {
      const sender = item.senderThreadId ?? threadId;
      if (item.tool === "spawnAgent" || isOwn(sender)) for (const id of item.receiverThreadIds ?? []) adopt(id, sender);
    }
    if (item?.type === "subAgentActivity" && (item.kind === "started" || isOwn(threadId))) adopt(item.agentThreadId, threadId);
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
    /** Уведомление app-server. true — оно от помощника (или хода неизвестного потока), а не от хода самого агента. */
    note({ method, params }) {
      const id = params?.threadId;
      adoptFrom(params?.item, id);
      if (!isHelper(id)) return noteStranger(method, id);
      if (TURN_OVER.has(method)) { if (running.delete(id)) changed(); }
      else if (method === "turn/started") { const fresh = !running.has(id); running.set(id, now()); if (fresh) changed(); }
      else if (running.has(id)) running.set(id, now());
      return true;
    },
    /** Работает ли хоть один помощник. */
    any: () => running.size > 0,
    /** Работают ли помощники потока threadId (их помощники — тоже его). */
    working(threadId) { return Boolean(threadId) && [...running.keys()].some((id) => id !== threadId && ancestors(id).has(threadId)); },
    /** app-server завершился: помощники — вместе с ним. */
    clear() { parents.clear(); strangers.clear(); if (running.size) { running.clear(); changed(); } },
  };
}
