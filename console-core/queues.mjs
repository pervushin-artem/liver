// Очереди работы: предел одновременных дел и «по одному на ключ». Зовут запуск агентов
// (platform/agent-launch-win.mjs), ввод в консоли (platform/consoles.mjs, consoles-win.mjs) и
// держатель консоли (console-host/holder.mjs).

/** Не больше limit дел разом: slot(run) — ответ run; лишние ждут по порядку. */
export function limiter(limit) {
  const waiting = [];
  let active = 0;
  return async (run) => {
    if (active >= limit) await new Promise((go) => waiting.push(go)); // место передаёт закончивший
    else active++;
    try { return await run(); } finally { if (waiting.length) waiting.shift()(); else active--; }
  };
}

/** По одному делу на ключ, по порядку: inTurn(key, run) — ответ run. Ключ без дел забывается. */
export function turnByKey() {
  const keys = new Map(); // ключ → { slot, users }
  return async (key, run) => {
    const entry = keys.get(key) ?? { slot: limiter(1), users: 0 };
    keys.set(key, entry);
    entry.users++;
    try { return await entry.slot(run); } finally { if (--entry.users === 0) keys.delete(key); }
  };
}
