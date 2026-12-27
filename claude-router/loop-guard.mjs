// Сторож петли «бот отвечает боту» и предел частоты ответов чата.
//
// Два агента в одной группе могут бесконечно отвечать друг другу: каждый ход стоит
// подписки, а люди в группе получают поток. Решение — счётчиком, а не просьбой в промпте:
// - botStreak: подряд пришедшие сообщения ботов без человека между ними. Человек
//   обнуляет счёт; на maxConsecutive чат встаёт на паузу (loop-paused) до кнопки
//   «Продолжить» в панели;
// - не больше maxBotTurnsPerHour сообщений ботов за час, иначе та же пауза;
// - сообщение бота отдаётся сессии не раньше debounceMs: ответы ботов друг другу
//   склеиваются в один ход, а не плодят ходы;
// - ответы самой сессии: не больше replyBurst в минуту и replyPer10Min за 10 минут
//   (кроме лички владельца — там долгие задачи шлют ход работы). checkReply только смотрит,
//   noteReply записывает ушедший ответ, allowReply — оба разом.
// Пауза хранится в state.json чата и переживает перезапуск роутера.

export const LOOP_DEFAULTS = { maxConsecutive: 6, maxBotTurnsPerHour: 20, debounceMs: 5000, replyBurst: 5, replyPer10Min: 20 };

export function createLoopGuard({ store, config = {}, ownerKey = "", now = () => Date.now(), log = () => {}, onPause = () => {} }) {
  const cfg = { ...LOOP_DEFAULTS, ...(config ?? {}) };
  const replies = new Map();

  function pause(key, why) {
    store.patchState(key, { loopPaused: true, loopReason: why });
    log(`чат ${key}: пауза петли — ${why}`);
    onPause(key);
  }

  /** Можно ли сейчас ответить в чат (пределы ответов); ничего не записывает. */
  function checkReply(key) {
    if (key === ownerKey) return { ok: true };
    const t = now();
    const list = (replies.get(key) ?? []).filter((x) => x > t - 600_000);
    replies.set(key, list);
    if (list.filter((x) => x > t - 60_000).length >= cfg.replyBurst) return { ok: false, reason: `предел: не больше ${cfg.replyBurst} ответов в минуту в этот чат` };
    if (list.length >= cfg.replyPer10Min) return { ok: false, reason: `предел: не больше ${cfg.replyPer10Min} ответов за 10 минут в этот чат` };
    return { ok: true };
  }

  /** Ответ в чат ушёл — записать его в пределы. */
  function noteReply(key) {
    if (key !== ownerKey) replies.set(key, [...(replies.get(key) ?? []), now()]);
  }

  return {
    config: cfg,
    /** Пускать ли сообщение в очередь чата. false — отброшено (пауза). */
    admit(key, { fromBot }) {
      const st = store.readState(key);
      if (st.loopPaused) return false;
      if (!fromBot) {
        if (st.botStreak) store.patchState(key, { botStreak: 0 });
        return true;
      }
      const hour = now() - 3600_000;
      const times = [...(st.botTimes ?? []).filter((t) => t > hour), now()];
      const streak = (st.botStreak ?? 0) + 1;
      store.patchState(key, { botStreak: streak, botTimes: times });
      if (streak > cfg.maxConsecutive) { pause(key, `${streak} сообщений ботов подряд без человека`); return false; }
      if (times.length > cfg.maxBotTurnsPerHour) { pause(key, `${times.length} сообщений ботов за час`); return false; }
      return true;
    },
    paused(key) { return store.readState(key).loopPaused === true; },
    resume(key) {
      store.patchState(key, { loopPaused: false, loopReason: null, botStreak: 0, botTimes: [] });
      log(`чат ${key}: петля снята с паузы`);
    },
    /** Что из очереди можно отдать сейчас: сообщение бота ждёт debounceMs. */
    ready(key, queue) {
      const last = queue.at(-1);
      if (last?.fromBot && now() - Number(last.receivedAt ?? 0) < cfg.debounceMs) return [];
      return queue;
    },
    checkReply,
    noteReply,
    /** Проверка и запись разом (роутер: ответ считается до отправки). */
    allowReply(key) {
      const verdict = checkReply(key);
      if (verdict.ok) noteReply(key);
      return verdict;
    },
  };
}
