// Строка уведомлений службы агентов: последнее заметное событие (сон, пробуждение, таймер,
// будильник, подъём упавшего) — строкой над таблицей, как у супервизора Windows. Тексты — те же
// ключи ps.notice.*; через NOTICE_MS строка гаснет.

// Сколько держится строка уведомлений.
export const NOTICE_MS = 30 * 60_000;

export function createNoticeLine({ now }) {
  let last = null; // {key, params, at}
  return {
    notify(key, params) { last = { key, params, at: now() }; },
    /** Снять строку, если сейчас показана она (неполадка исправлена). */
    clear(key) { if (last?.key === key) last = null; },
    /** Текст для снимка на момент at или null — строки нет или она погасла. */
    text(at, t) {
      return last && at - last.at < NOTICE_MS ? `${new Date(last.at).toTimeString().slice(0, 5)} ${t(last.key, last.params)}` : null;
    },
  };
}
