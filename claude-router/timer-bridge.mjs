// Таймеры панели в режиме «сессия на чат»: доставляет роутер, а не хук сессии.
//
// В общем режиме событие таймера будит сессию хук asyncRewake (console-core/timer-listener.mjs).
// Сессии чатов поднимаются и засыпают сами, хуков у них нет (A9, docs/ЧАТЫ.md), поэтому
// слушателем агента записывается сам роутер: он проверяет подпись события ключом агента,
// отмечает доставку и кладёт задание ходом в тот чат, где таймер завели; таймер из панели —
// в личку владельца. Чат неизвестен или больше не допущен — сбой с причиной, а не чужое
// задание под видом поручения владельца. Владельца нет — задание из панели ждёт.

import { rmSync } from "node:fs";

import {
  LISTENER_BEAT_MS, agentKey, chatsOfEvents, consoleState, formatPrompt, listenerFile, readInbox, readListener, rejectEvents, takeEvents, touchBeat, verifyEvent,
  withStoreLock,
} from "../console-core/timers.mjs";
import { writeFileAtomic } from "../console-core/fsutil.mjs";

export function createTimerBridge({ agentId, consoleHome, env = process.env, route, deliver, log = () => {}, pollMs = 1000 }) {
  const tenv = { ...env, AGENT_CONSOLE_HOME: consoleHome };
  const fail = typeof log.error === "function" ? log.error : log; // сбой — с уровнем error (bridge-log.mjs)
  let last = 0;
  let enabled = true;
  let beatAt = 0;

  function claim() {
    // Своё место — только отметиться (пульс, timers.mjs readListener); без замка хранилища.
    if (readListener(agentId, tenv)?.pid === process.pid) {
      if (Date.now() - beatAt >= LISTENER_BEAT_MS / 2) { beatAt = Date.now(); touchBeat(listenerFile(agentId, tenv)); }
      return;
    }
    withStoreLock(tenv, () => {
      const cur = readListener(agentId, tenv);
      if (cur?.pid === process.pid) return;
      writeFileAtomic(listenerFile(agentId, tenv), JSON.stringify({ pid: process.pid, claudePid: process.pid, sessionId: "chat-router", hook: "chat-router", startedAt: new Date().toISOString(), beat: true }));
      beatAt = Date.now();
    });
  }

  try { claim(); } catch (e) { enabled = false; fail(`таймеры не подключены: ${e.message}`); }

  return {
    poll() {
      if (!enabled || Date.now() - last < pollMs) return;
      last = Date.now();
      try {
        claim();
        const key = agentKey(agentId, tenv);
        // Набираемое супервизором в консоль (или набранное) — его: одно событие — один доставщик.
        const valid = readInbox(agentId, tenv).filter((e) => e.agent === agentId && verifyEvent(e, key) && consoleState(e) === null);
        if (!valid.length) return;
        const chats = chatsOfEvents(agentId, valid, tenv);
        for (const chat of new Set(chats.values())) {
          const events = valid.filter((e) => chats.get(e.id) === chat);
          const ids = events.map((e) => e.id);
          // Сбой одного чата не задерживает таймеры остальных.
          try {
            const to = route(chat); // { key, owner } | { reject } | null — ждать
            if (!to) continue;
            if (to.reject) {
              rejectEvents(agentId, ids, to.reject, { env: tenv });
              fail(`таймеры не доставлены (чат ${to.reject === "gone" ? "не допущен" : "неизвестен"}): ${ids.join(", ")}`);
              continue;
            }
            // Выбор, доставка и отметка — под одним замком хранилища (takeEvents): захват ввода
            // в консоль между ними невозможен. Ход не встал в очередь — события остаются.
            const taken = takeEvents(agentId, events, { env: tenv, via: "hook", hand: (free) => deliver(to.key, formatPrompt(free, { foreignChat: !to.owner })) });
            if (taken.length) log(`таймеры доставлены в чат ${to.key}: ${taken.map((e) => e.id).join(", ")}`);
          } catch (e) { fail(`таймеры ${ids.join(", ")}: ${e.message}`); }
        }
      } catch (e) { fail(`таймеры: ${e.message}`); }
    },
    release() {
      try { withStoreLock(tenv, () => { if (readListener(agentId, tenv)?.pid === process.pid) rmSync(listenerFile(agentId, tenv), { force: true }); }); } catch { /* ignore */ }
    },
  };
}
