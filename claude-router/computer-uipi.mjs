// Управление компьютером: дойдёт ли ввод до окна в фокусе (Windows, UIPI) и что сказать агенту
// (computer.mjs — сессия управления; факты даёт computer-win.ps1, команда foreground).
// --- Дойдёт ли ввод (Windows, UIPI) ------------------------------------------------------
// Windows не пропускает мышь и клавиатуру агента к окну, чей процесс выше по уровню
// целостности («Диспетчер задач», программа «от имени администратора»), и SendInput при этом
// может отвечать успехом. Помощник computer-win.ps1 даёт факты (команда foreground), решает
// inputBlocked ниже; курсор до нажатия сверяет сам помощник — с допуском PLACE_TOLERANCE_PX
// из команды. Повышать права агента (UAC, uiAccess) владелец не разрешил.

// Уровень обычной программы пользователя: свой уровень не узнали — считаем таким.
const MEDIUM_INTEGRITY = 0x2000;

/**
 * Ввод не дойдёт — отказать заранее: уровень окна в фокусе известен и выше нашего. Только отказ
 * в доступе (уровень не узнать) — не отказ: так бывает и у игр с защитой от читов, и у окна под
 * чужим пользователем, а ввод к ним доходит; мышь тогда держит сверка курсора (NOPLACE).
 * self — наш уровень (-1 — не узнать), fg — { level } окна в фокусе или null.
 */
export function inputBlocked(self, fg) {
  if (!fg) return false;
  const own = Number.isFinite(self) && self >= 0 ? self : MEDIUM_INTEGRITY;
  return Number.isFinite(fg.level) && fg.level > own;
}

// Сколько курсор может не дойти до точки агента без отказа: округление у мониторов с другим
// масштабом. Дальше — помощник Windows бросает действие до нажатия (NOPLACE): допуск уходит
// ему в команде (tolerance), сверяет он — только он знает, где курсор встал, до клика.
export const PLACE_TOLERANCE_PX = 3;

const WINDOW_LABEL_MAX = 80;
/** Окно для текста агенту: «заголовок» (программа); без того и другого — null. */
export function windowLabel(fg) {
  const clean = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
  let title = clean(fg?.title);
  if (title.length > WINDOW_LABEL_MAX) title = `${title.slice(0, WINDOW_LABEL_MAX - 1)}…`;
  const app = clean(fg?.app).slice(0, 40);
  if (title && app) return `«${title}» (${app})`;
  if (title) return `«${title}»`;
  return app || null;
}

/**
 * Что сказать агенту, когда ввод не дойдёт: t — переводчик (console-core/i18n.mjs). Уровень
 * окна известен — «с правами администратора»; только отказ в доступе — осторожнее: так бывает и
 * у программ под чужим пользователем или с защитой от читов.
 */
export function inputBlockedText(t, fg) {
  const window = windowLabel(fg);
  const key = Number.isFinite(fg?.level) && fg.level >= 0 ? "computer.input.blocked" : "computer.input.closed";
  return window ? t(key, { window }) : t(`${key}_unnamed`);
}
