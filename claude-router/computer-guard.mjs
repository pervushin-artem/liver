// Защита владельца на Linux и macOS поверх драйвера: курсор сдвинулся не агентом — остановка;
// плашка, резерв для скриптов агента (computer.mjs — сессия управления; плашка — computer-ui.mjs).
import { IDLE_RELEASE_MS, STOPPED_TEXT } from "./computer-defs.mjs";
import { heldFrom } from "./computer-input.mjs";
import { warnDefault } from "./computer-process.mjs";

// Сколько курсор может «уплыть» без человека: округление координат, сглаживание мыши.
const DRIFT_PX = 4;

/**
 * Защита владельца на Linux и macOS поверх драйвера: курсор сдвинулся не агентом — значит,
 * мышь взял человек; агент остановлен (HUMAN) до resume — нового сообщения владельца.
 * В начале работы — уведомление (notify), что компьютером управляет агент.
 */
export function ownerGuard(driver, { notify = () => {}, overlay = null, now = Date.now, pollMs = 500, timers = { set: setInterval, clear: clearInterval }, later = { set: setTimeout, clear: clearTimeout }, warn = warnDefault } = {}) {
  let expected = null; // где агент оставил курсор
  // Плашка и курсор агента (computer-overlay.mjs): видна, пока агент работает; гаснет по
  // computer_done, остановке и через 30 с без действий — как у Windows.
  let idleTimer = null;
  const overlayOff = () => { if (idleTimer) { later.clear(idleTimer); idleTimer = null; } overlay?.hide(); };
  const overlayOn = (at) => {
    if (!overlay) return;
    overlay.show();
    if (at) overlay.point(at.x, at.y);
    if (idleTimer) later.clear(idleTimer);
    idleTimer = later.set(() => { idleTimer = null; overlay.hide(); }, IDLE_RELEASE_MS);
    idleTimer?.unref?.();
  };
  let lastAction = 0;
  let stopped = false;
  // Зажато ли что-то (по ответам драйвера). Пока зажато, мышь сверяется и между действиями
  // агента: владелец двинул мышь — всё отпускается сразу, а не при следующем вызове; 30 с
  // без действий — тоже отпускается.
  let holding = false;
  let poll = null;
  let busy = 0;
  const human = () => Object.assign(new Error(STOPPED_TEXT), { stopped: true });
  // Резерв (computer_reserve): "keys" — скрипты агента только печатают, мышь сверяется и между
  // напоминаниями (каждые pollMs); "mouse" — скрипты водят мышью сами, сверки нет, забрать
  // управление — Ctrl+Esc плашки (её глобальная клавиша). Без плашки "mouse" не принимается.
  let reserveInput = null;
  const reserving = () => reserveInput !== null && now() - lastAction < IDLE_RELEASE_MS;
  // Владелец забрал управление: сразу всё отпустить и сказать createComputer (событие STOPPED),
  // не дожидаясь следующего вызова агента.
  const listeners = new Set();
  const ownerStopped = () => {
    const first = !stopped;
    stopped = true; expected = null; reserveInput = null; overlayOff();
    releaseAll().catch(() => {});
    if (first) for (const fn of listeners) { try { fn({ event: "STOPPED" }); } catch { /* слушатель сам разберётся */ } }
  };
  // Ctrl+Esc на плашке — то же, что движение мыши владельцем.
  overlay?.onStop(ownerStopped);
  // Плашка ушла посреди резерва "mouse" — у владельца нет Ctrl+Esc: сразу назад к сверке мыши
  // (с того места, где курсор сейчас). Скрипт, который водит мышью, тогда остановится — это
  // лучше, чем владелец без способа забрать управление.
  overlay?.onGone?.(() => {
    if (reserveInput !== "mouse") return;
    reserveInput = "keys";
    cursor().then((c) => { if (reserveInput === "keys" && !stopped && c.x !== undefined) expected = { x: c.x, y: c.y }; }).catch(() => {});
    schedule();
  });
  const cursor = async () => {
    const info = await driver.call({ op: "screens" });
    return Number.isFinite(info.cx) && Number.isFinite(info.cy) ? { x: info.cx, y: info.cy, info } : { info };
  };
  // Курсор не прочитать — закрыто, а не открыто: молча не работающая защита хуже остановки.
  const drifted = (at) => at.x === undefined || Math.abs(at.x - expected.x) > DRIFT_PX || Math.abs(at.y - expected.y) > DRIFT_PX;
  const watching = () => holding || reserveInput === "keys";
  const schedule = () => {
    if (watching() && !poll) { poll = timers.set(() => { tick().catch(() => {}); }, pollMs); poll?.unref?.(); }
    else if (!watching() && poll) { timers.clear(poll); poll = null; }
  };
  const noteHeld = (result) => {
    const h = heldFrom(result);
    if (h) holding = h.keys.length + h.buttons.length > 0;
    schedule();
  };
  const releaseAll = async () => {
    try { noteHeld(await driver.call({ op: "up", all: true })); } catch (error) { warn(`зажатое не отпущено: ${error.message}`); }
    holding = false;
    schedule();
  };
  async function tick() {
    if (busy || !watching()) return;
    busy++;
    try {
      if (now() - lastAction >= IDLE_RELEASE_MS) { expected = null; reserveInput = null; await releaseAll(); return; }
      if (!expected || stopped || reserveInput === "mouse") return;
      if (drifted(await cursor().catch(() => ({})))) ownerStopped();
    } finally { busy--; }
  }
  // Курсор двигают: мышь (точка известна — там его и ждать) и относительный сдвиг (точку
  // считает система со своей скоростью указателя, игра может вернуть курсор в центр, — поэтому
  // её читают после сдвига, а не вычисляют).
  const ACTS = new Set(["move", "click", "drag", "scroll", "type", "keys", "down", "moveBy"]);
  async function guarded(op) {
    if (op.op === "resume") { stopped = false; expected = null; reserveInput = null; return driver.call(op); }
    const active = (expected || reserving()) && now() - lastAction < IDLE_RELEASE_MS;
    if (!active) { expected = null; reserveInput = null; }
    // Резерв "mouse": мышью водят скрипты агента — сверять не с чем.
    if (reserveInput === "mouse") expected = null;
    // Сверка и перед «закончил»: иначе агент, звавший done перед каждым действием,
    // обнулял бы сверку и движение владельца не замечалось бы никогда.
    let at = null;
    if (expected && !stopped) {
      at = await cursor().catch(() => ({}));
      if (drifted(at)) ownerStopped();
    }
    if (op.op === "release") {
      expected = null; lastAction = 0; reserveInput = null;
      overlayOff();
      const r = await driver.call(op);
      holding = false; noteHeld(r);
      // Остановлен до «закончил» — сказать: аренда тогда владельцу (createComputer).
      return stopped ? { ...r, stopped: true } : r;
    }
    // Отпустить можно всегда; после остановки всё уже отпущено — агенту сказать, что произошло.
    if (op.op === "up") {
      if (stopped) { await releaseAll(); throw human(); }
      const r = await driver.call(op);
      noteHeld(r);
      return r;
    }
    if (stopped) throw human();
    // Резерв (computer_reserve): ввод шлют скрипты агента — плашка и сверка мыши держатся без
    // действий; курсор сверяется, как перед любым действием (выше).
    if (op.op === "keep") {
      // "mouse" — только с плашкой: её Ctrl+Esc — единственный верный способ забрать управление,
      // когда мышью водят скрипты. Плашка не поднялась — сверка мыши, как у "keys".
      // Принимается только с готовой плашкой, занявшей Ctrl+Esc (ждём её ready до первого
      // напоминания); иначе — отказ с причиной, и резерв откатывается.
      if (op.input === "mouse" && reserveInput !== "mouse") {
        const reason = !overlay ? "none" : overlay.failed?.() ? "start" : await (overlay.stopKey?.() ?? Promise.resolve("shortcut"));
        if (reason) throw Object.assign(new Error(`no stop key: ${reason}`), { noStopKey: reason });
      }
      const canKey = Boolean(overlay) && !overlay.failed?.();
      if (!active && !canKey) { try { await notify(); } catch { /* уведомление не обязательно */ } }
      reserveInput = op.input === "mouse" && canKey ? "mouse" : "keys";
      if (reserveInput === "mouse") expected = null;
      else if (!expected) { const c = await cursor().catch(() => ({})); expected = c.x === undefined ? null : { x: c.x, y: c.y }; }
      lastAction = now();
      overlayOn(expected);
      overlay?.mode?.(reserveInput === "mouse");
      schedule();
      return {};
    }
    if (op.op === "screens" && at?.info) return at.info;
    // Снимок — без плашки: прячется на время снимка и возвращается.
    if (op.op === "screenshot" && overlay?.visible()) {
      await overlay.hideForCapture();
      try { return await driver.call(op); } finally { overlay.show(); }
    }
    if (!ACTS.has(op.op)) return driver.call(op);
    // Начало работы: первое действие ждёт готовности плашки (закрытой от простоя или ещё не
    // поднятой), но не дольше её срока. Пока поднималась, владелец мог забрать управление.
    let late = false;
    if (!active && overlay && !overlay.failed?.()) {
      late = (await overlay.raised?.()) === false;
      if (stopped) throw human();
    }
    // Плашки нет, её окно не поднялось (нет графики для Electron) или к сроку не готово — уведомление;
    // забрать управление тогда можно движением мыши.
    if (!active && (!overlay || overlay.failed?.() || late)) { try { await notify(); } catch { /* уведомление не обязательно */ } }
    const point = op.op === "drag" ? { x: op.toX, y: op.toY } : Number.isFinite(op.x) ? { x: op.x, y: op.y } : null;
    // Печать и клавиши курсор не двигают: ждём его там же, где он был ДО действия. Прочитать
    // после — значило бы принять за «оставленное агентом» место, куда владелец увёл мышь,
    // пока шла долгая печать.
    const before = point || op.op === "moveBy" ? null : (at?.x !== undefined ? { x: at.x, y: at.y } : null) ?? (await cursor().catch(() => ({}))) ?? null;
    const result = await driver.call(op);
    lastAction = now();
    expected = reserveInput === "mouse" ? null : op.op === "moveBy" ? await cursor().catch(() => null) : point ?? before;
    if (expected?.x === undefined) expected = null;
    overlayOn(expected);
    noteHeld(result);
    return result;
  }
  return {
    async call(op) {
      busy++;
      try { return await guarded(op); } finally { busy--; }
    },
    /** События: {"event":"STOPPED"} — владелец забрал управление (мышь, Ctrl+Esc плашки). */
    onEvent(fn) { listeners.add(fn); const off = driver.onEvent?.(fn); return () => { listeners.delete(fn); off?.(); }; },
    /** Не закрывать плашку и драйвер от простоя, пока fn() — true. */
    keepWhile(fn) { overlay?.keepWhile?.(fn); driver.keepWhile?.(fn); },
    close() { holding = false; reserveInput = null; schedule(); overlayOff(); overlay?.close(); driver.close(); },
  };
}
