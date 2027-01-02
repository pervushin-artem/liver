// Управление компьютером: дойдёт ли ввод до окна в фокусе (Windows, UIPI) и что сказать агенту
// (computer.mjs — сессия управления; факты даёт computer-win.ps1, команды foreground и target).
// --- Дойдёт ли ввод (Windows, UIPI) ------------------------------------------------------
// Windows не пропускает мышь и клавиатуру агента к окну, чей процесс выше по уровню
// целостности («Диспетчер задач», программа «от имени администратора»), и SendInput при этом
// может отвечать успехом. Помощник computer-win.ps1 даёт факты (команды foreground и target,
// computer-win-focus.ps1), решают inputBlocked и focusPlan ниже; курсор до нажатия сверяет сам
// помощник — с допуском PLACE_TOLERANCE_PX из команды. Повышать права агента (UAC, uiAccess)
// владелец не разрешил. Окно администратора лишь в фокусе — агент выводит вперёд окно, куда
// идёт ввод (команда raise), и только если это окно не выше нашего уровня. На macOS и Linux UIPI
// нет: их драйверы фокус не сообщают (reportsForeground), и ничего из этого там не делается.

// Уровень обычной программы пользователя: свой уровень не узнали — считаем таким.
const MEDIUM_INTEGRITY = 0x2000;
const ownLevel = (self) => (Number.isFinite(self) && self >= 0 ? self : MEDIUM_INTEGRITY);

/**
 * Ввод не дойдёт — отказать заранее: уровень окна в фокусе известен и выше нашего. Только отказ
 * в доступе (уровень не узнать) — не отказ: так бывает и у игр с защитой от читов, и у окна под
 * чужим пользователем, а ввод к ним доходит; мышь тогда держит сверка курсора (NOPLACE).
 * self — наш уровень (-1 — не узнать), fg — { level } окна в фокусе или null.
 */
export function inputBlocked(self, fg) {
  if (!fg) return false;
  return Number.isFinite(fg.level) && fg.level > ownLevel(self);
}

// Сколько курсор может не дойти до точки агента без отказа: округление у мониторов с другим
// масштабом. Дальше — помощник Windows бросает действие до нажатия (NOPLACE): допуск уходит
// ему в команде (tolerance), сверяет он — только он знает, где курсор встал, до клика.
export const PLACE_TOLERANCE_PX = 3;

/**
 * Можно ли вывести окно вперёд вместо окна администратора в фокусе: окно известно, не самого
 * помощника, не то же, что в фокусе, и его уровень прочитан и не выше нашего. Уровень не узнать
 * (отказ в доступе) — нельзя: это может быть окно администратора, а его агент не трогает.
 */
function raisable(self, fg, target) {
  if (!target || target.own === true || target.id === undefined || target.id === null || target.id === "") return false;
  if (fg && fg.id !== undefined && fg.id !== null && String(fg.id) === String(target.id)) return false;
  return target.denied !== true && Number.isFinite(target.level) && target.level >= 0 && target.level <= ownLevel(self);
}

/**
 * Что делать перед вводом: "go" — ввод дойдёт; "raise" — в фокусе окно выше нашего, а окно, куда
 * идёт ввод (target: под точкой мыши или последнее окно агента), можно вывести вперёд; "refuse" —
 * честный отказ. self — наш уровень, fg — окно в фокусе, target — { id, level, denied, own } или null.
 */
export function focusPlan(self, fg, target) {
  if (!inputBlocked(self, fg)) return "go";
  return raisable(self, fg, target) ? "raise" : "refuse";
}

/**
 * Фокус правда перешёл: в фокусе target или его диалог (owner — окно-владелец верхнего уровня:
 * SwitchToThisWindow отдаёт фокус открытому диалогу окна), и ввод к нему дойдёт.
 */
export function focusMoved(self, fg, target) {
  if (!target || !fg || fg.id === undefined || fg.id === null) return false;
  const same = String(fg.id) === String(target.id) || (fg.owner !== undefined && fg.owner !== null && String(fg.owner) === String(target.id));
  return same && !inputBlocked(self, fg);
}

/** Окно в фокусе можно запомнить как последнее окно агента: номер есть, оно не помощника и не выше нас. */
export function rememberable(self, fg) {
  return raisable(self, null, fg);
}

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

/** Окно администратора под точкой мыши, а в фокусе другое: что сказать агенту. */
export function pointBlockedText(t, target) {
  const window = windowLabel(target);
  return window ? t("computer.input.point_blocked", { window }) : t("computer.input.point_blocked_unnamed");
}

/**
 * Окно администратора в фокусе, окно target вывести вперёд не вышло (Windows держит фокус: владелец
 * трогал мышь и клавиатуру недавно) — что сказать агенту.
 */
export function raiseFailedText(t, fg, target) {
  const window = windowLabel(fg) ?? t("computer.input.admin_window");
  return t("computer.input.raise_failed", { window, target: windowLabel(target) ?? t("computer.input.target_window") });
}
