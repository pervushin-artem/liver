// Замки экземпляров агентов, чьих процессов служба не нашла (service.mjs). Замок занят — агент
// работает, запущенный мимо панели так, что по файлам и командной строке его не опознать: он не
// «закрыт» и не «упал». Состояние manual даёт rowState (supervise-plan.mjs); то же у супервизора
// Windows — Get-AgentLockState в panel/supervisor-agent-state.ps1.
//
// Проход присмотра синхронный, а замок спрашивают у сокета или помощника: check отдаёт последний
// ответ и заказывает следующий. Занятым агент считается, только когда замок держат CONFIRM_MS подряд:
// лаунчер, который поднимается или прибирает за вышедшим агентом, — не ручной запуск. Лаунчер самой
// службы сюда не попадает: он и есть процесс агента (agent-process.mjs), и пока он убирает, агент жив,
// а «Остановить» и «Перезапустить» ждут его выхода и снимают не дождавшись.

import { LOCK_WAIT_MS } from "../agent-reap.mjs";

const ASK_EVERY_MS = 5_000;
/** Предел уборки с запасом (console-core/agent-owner.json): дольше замок держит уже не она. */
export const CONFIRM_MS = LOCK_WAIT_MS;

/** held(stateDir) → обещание true | false; без него (null) замков не спрашивают. onError — неполадка опроса. */
export function createLockWatch({ held, now = Date.now, onError = () => {} }) {
  const seen = new Map(); // ключ агента → { askedAt, since — с какого времени занят или null, asking }
  async function ask(agent) {
    if (!held || !agent.stateDir) return false;
    return held(agent.stateDir);
  }
  function refresh(agent, entry) {
    entry.asking = true;
    entry.askedAt = now();
    ask(agent).then((busy) => { entry.since = busy ? entry.since ?? entry.askedAt : null; }, onError).finally(() => { entry.asking = false; });
  }
  return {
    /** Занят ли замок прямо сейчас. */
    ask,
    /** Подтверждено ли, что замок держат давно; заодно заказать следующий опрос. */
    check(agent) {
      if (!held) return false;
      if (!seen.has(agent.key)) seen.set(agent.key, { askedAt: -Infinity, since: null, asking: false });
      const entry = seen.get(agent.key);
      if (!entry.asking && now() - entry.askedAt >= ASK_EVERY_MS) refresh(agent, entry);
      return entry.since !== null && now() - entry.since >= CONFIRM_MS;
    },
    /** Процесс нашёлся: отсчёт — заново. */
    forget: (agent) => { seen.delete(agent.key); },
  };
}
