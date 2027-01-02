// Управление компьютером: дойдёт ли ввод до нужного окна (computer.mjs — сессия управления).
// Решения и тексты — computer-uipi.mjs; здесь — вопросы драйверу и последнее окно агента.
//
// Ввод, который Windows не пропустит (UIPI), — понятный отказ агенту, а не «Клик (x, y)».
// Спрашивается только драйвер, который умеет (computer-win.ps1); не ответил — ввод идёт как
// обычно, а промах курсора всё равно заметит сверка (notReached).
import { focusMoved, focusPlan, inputBlocked, inputBlockedText, pointBlockedText, raiseFailedText, rememberable } from "./computer-uipi.mjs";

/** session — общее сессии управления (computer.mjs): driver, held, tr, warn. */
export function createFocus({ driver, held, tr, warn }) {
  // Последнее окно агента (номер окна системы): названное снимком window, окно под точкой
  // прошедшего действия мыши или окно в фокусе, когда прошли клавиши. Его выводят вперёд перед
  // клавишами, если в фокусе окно администратора (UIPI, Windows). computer_done и остановка
  // владельцем его забывают.
  let lastWindow = null;

  /** Вопрос драйверу; остановка владельцем — дальше, другой сбой — null и строка в журнал. */
  async function ask(op, problem) {
    try { return await held.call(op); } catch (error) {
      if (error.stopped) throw error;
      warn(`${problem}: ${error.message}`);
      return null;
    }
  }
  const foreground = async () => (driver.reportsForeground ? ask({ op: "foreground" }, "окно в фокусе не узнать") : null);
  // Окно, куда идёт ввод: под точкой мыши (point — настоящие пиксели) или последнее окно агента.
  async function inputTarget(point) {
    const op = point ? { op: "target", x: point.x, y: point.y } : lastWindow ? { op: "target", window: lastWindow } : null;
    return op ? (await ask(op, "окно для ввода не узнать"))?.target ?? null : null;
  }

  /** Где сейчас курсор (настоящие пиксели) или null — тогда мышь просто встанет в точку. */
  async function cursorNow() {
    try {
      const info = await driver.call({ op: "screens" });
      return Number.isFinite(info?.cx) && Number.isFinite(info?.cy) ? { x: info.cx, y: info.cy } : null;
    } catch (error) {
      if (error.stopped) throw error;
      return null;
    }
  }

  return {
    cursorNow,
    remember(id) { lastWindow = id; },
    forget() { lastWindow = null; },
    /**
     * В фокусе окно администратора, а ввод — в другое окно не выше нашего: сначала вывести его
     * вперёд (focusPlan) и проверить, что фокус правда перешёл (focusMoved); иначе честный отказ.
     * С окном администратора ничего не делается: ни ввода, ни переключения на него.
     * point — точка мыши (настоящие пиксели); atCursor — мышь там, где курсор: его место читается,
     * только если ввод упёрся в окно администратора (сдвиг мыши в игре не ждёт лишних вопросов) или
     * нажимается кнопка (press). Окно администратора под точкой, когда в фокусе другое, — тоже
     * отказ: ввод к нему Windows отбрасывает молча. to — где кончается перетаскивание.
     */
    async assertInputReaches(point = null, { atCursor = false, press = false, to = null } = {}) {
      const f = await foreground();
      if (!f) return;
      const end = to && await inputTarget(to);
      if (inputBlocked(f.self, end)) throw new Error(pointBlockedText(tr(), end));
      if (!inputBlocked(f.self, f.fg)) {
        // Мышь — окно под точкой (клик мог перевести фокус туда), клавиши — окно в фокусе.
        const place = point ?? (press ? await cursorNow() : null);
        const used = place ? await inputTarget(place) : f.fg;
        if (inputBlocked(f.self, used)) throw new Error(pointBlockedText(tr(), used));
        if (rememberable(f.self, used)) lastWindow = String(used.id);
        return;
      }
      const target = await inputTarget(point ?? (atCursor ? await cursorNow() : null));
      if (focusPlan(f.self, f.fg, target) !== "raise") throw new Error(inputBlockedText(tr(), f.fg));
      const raised = await ask({ op: "raise", window: String(target.id) }, "окно не вывести вперёд");
      const after = raised?.moved === true ? await foreground() : null;
      if (!after || !focusMoved(after.self, after.fg, target)) throw new Error(raiseFailedText(tr(), f.fg, target));
      lastWindow = String(target.id);
    },
    /** Курсор не дошёл до точки (Windows отказала или молча не сдвинула): почему — по окну в фокусе. */
    async notReached(args) {
      const f = await foreground();
      // Курсор не встал, а процесс окна закрыт для нас — вероятно, оно и мешает: сказать об этом.
      if (f && (inputBlocked(f.self, f.fg) || f.fg?.denied === true)) return new Error(inputBlockedText(tr(), f.fg));
      return new Error(tr()("computer.input.missed", { x: args.x, y: args.y }));
    },
  };
}
