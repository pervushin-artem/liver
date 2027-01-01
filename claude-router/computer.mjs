// Управление компьютером для агента (просьба владельца 02.12.2026: «чтобы любой агент по
// моему запросу мог пользоваться компьютером»): снимок экрана, мышь, клавиатура.
//
// Кто может: в режиме «сессия на чат» — только сессия лички владельца (роутер router.mjs и
// права сессии session-runner.mjs); в общем режиме — агент, которому может писать один
// владелец (console-core/computer-access.mjs). Здесь — только как сделать.
//
// Координаты. Модель видит уменьшенный снимок одного монитора и называет точки в его
// пикселях; модуль переводит их в настоящие (физические пиксели общего рабочего стола).
// Поэтому любое действие с координатами — после снимка: без него не с чем сверять.
//
// Драйверы: Windows — computer-win.ps1 (процесс PowerShell, пока он нужен, — computer-helper.mjs;
// ничего ставить не нужно); Linux — xdotool и ImageMagick (только X11); macOS — screencapture, sips и
// cliclick (brew install cliclick).
//
// Как владелец забирает управление. Windows: ввод человека перехвачен, на экране плашка,
// Ctrl+Esc — забрать. Linux и macOS перехватить ввод без прав администратора не дают,
// поэтому там (ownerGuard) та же плашка, свечение по краям и курсор агента — окном Electron
// программы Liver (computer-overlay.mjs, с 16.12.2026), Ctrl+Esc тоже забирает управление,
// а ещё — просто движение мыши: курсор не там, где его оставил агент, — агент остановлен до
// нового сообщения владельца. Нет Electron (копия из git) — вместо плашки уведомление.
//
// Игры (просьба владельца 04.12.2026): относительный сдвиг мыши (computer_move_by — игры
// читают движение, а не место курсора), удержание клавиш и кнопок между вызовами
// (computer_hold / computer_release: нажал, смотрит снимки, отпускает, когда решит) и серия
// действий одним вызовом (computer_sequence). Зажатое никогда не остаётся зажатым: его
// отпускает драйвер при computer_done, через 30 секунд без действий, когда владелец забирает
// управление и когда драйвер или сессия заканчиваются.
//
// Компьютер один на всех агентов (просьба владельца 27.12.2026): первое действие берёт аренду
// (console-core/computer-lease.mjs), занят другим агентом — отказ с тем, кто держит и как его
// спросить; computer_status — кто за компьютером, computer_wait — очередь с письмом панели,
// когда освободится.
//
// Этот файл — сессия управления (createComputer: инструменты computer_*, аренда, резерв,
// остановка владельцем) и прежние имена для других модулей и тестов. Остальное — модулями
// computer-*.mjs; карта — docs/ЧАТЫ.md, «Код управления компьютером».

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FALLBACK, readLanguage, translator } from "../console-core/i18n.mjs";
import {
  FULL_MAX, IDLE_RELEASE_MS, KEEP_MS, MAX_DELTA, MAX_HOLD_MS, MAX_MOVE_MS, MAX_RESERVE_MIN, MAX_SEQ_MS, MAX_SEQ_STEPS, MAX_TEXT, STOPPED_TEXT, TYPE_CHUNK, ZOOM_MAX,
} from "./computer-defs.mjs";
import {
  MODIFIER_NAMES, fit, forbidCtrlEsc, heldFrom, heldText, humanPath, modsNote, normKey, num, parseButton, parseKeys, parseModifiers, relativeSteps,
} from "./computer-input.mjs";
import { warnDefault } from "./computer-process.mjs";
import { ownerIdleReader, platformDriver } from "./computer-platform.mjs";
import { PLACE_TOLERANCE_PX, focusMoved, focusPlan, inputBlocked, inputBlockedText, raiseFailedText, rememberable } from "./computer-uipi.mjs";

// Тестам и другим модулям — прежние имена отсюда.
export {
  COMPUTER_TOOLS, COMPUTER_TOOL_DEFS, FULL_MAX, KEEP_MS, LEASE_TOOLS, MAX_DELTA, MAX_HOLD_MS, MAX_MOVE_MS, MAX_RESERVE_MIN, MAX_SEQ_MS, MAX_SEQ_STEPS, MAX_TEXT,
  STOPPED_TEXT, ZOOM_MAX, computerInstructions, reserveStopText,
} from "./computer-defs.mjs";
export { CTRL_ESC_TEXT, fit, humanPath, parseModifiers, relativeSteps } from "./computer-input.mjs";
export { processDriver } from "./computer-process.mjs";
export { WAYLAND_TEXT, cursorArrowArgs, graphicalEnv, linuxDriver, xKey } from "./computer-linux.mjs";
export { MAC_ACCESS_TEXT, MAC_EVENTS_JXA, MAC_KEYCODES, MAC_SCREEN_TEXT, macDriver, macKeys } from "./computer-mac.mjs";
export { ownerGuard } from "./computer-guard.mjs";
export { agentDisplayName, overlayProcess, uiTexts } from "./computer-ui.mjs";
export { ownerIdleReader, platformDriver } from "./computer-platform.mjs";
export { PLACE_TOLERANCE_PX, focusMoved, focusPlan, inputBlocked, inputBlockedText, raiseFailedText, windowLabel } from "./computer-uipi.mjs";

const SETTLE_MS = 700;
// Короткое нажатие в серии: игра опрашивает клавиши раз в кадр, нажатие без паузы она пропустит.
const TAP_MS = 50;

/**
 * Управление компьютером одной сессии. call(tool, args) → { text, image?: Buffer(PNG) }.
 * driver — { call(op), close() }; wait(ms) и dir — для проверок.
 */
export function createComputer({ driver = platformDriver(), lease = null, env = process.env, ownerIdle = ownerIdleReader({ driver, env }), ownerAt = () => null, onStopped = () => {}, keepMs = KEEP_MS, retryMs = 1000, dir = null, wait = (ms) => new Promise((r) => setTimeout(r, ms)), rand = Math.random, now = Date.now, warn = warnDefault } = {}) {
  let last = null; // { index, bounds, k } последнего полного снимка
  let seq = 0;

  // Что зажато (computer_hold, computer_sequence) — для запрета Ctrl+Esc и ответов агенту.
  // Отпускает драйвер (done, 30 с без действий, владелец забрал управление, конец процесса);
  // здесь только копия: по ответам драйвера, а без них — по своим командам.
  let heldKeys = new Set();
  let heldButtons = new Set();
  let lastCall = 0;
  const clearHeld = () => { heldKeys = new Set(); heldButtons = new Set(); };
  const currentHeld = () => { if (now() - lastCall > IDLE_RELEASE_MS) clearHeld(); return { keys: [...heldKeys], buttons: [...heldButtons] }; };
  const anyHeld = () => { const h = currentHeld(); return h.keys.length + h.buttons.length > 0; };
  function noteOp(op) {
    if (op.op === "release" || (op.op === "up" && op.all)) clearHeld();
    else if (op.op === "down") { for (const k of op.keys ?? []) heldKeys.add(normKey(k)); if (op.button) heldButtons.add(op.button); }
    else if (op.op === "up") { for (const k of op.keys ?? []) heldKeys.delete(normKey(k)); if (op.button) heldButtons.delete(op.button); }
  }
  async function call(op) {
    currentHeld();
    try {
      const result = await driver.call(op);
      noteOp(op);
      const h = heldFrom(result);
      if (h) { heldKeys = new Set(h.keys.map(normKey)); heldButtons = new Set(h.buttons); }
      lastCall = now();
      return result;
    } catch (error) {
      // Владелец забрал управление — драйвер уже всё отпустил.
      if (error.stopped) clearHeld();
      throw error;
    }
  }
  const heldNote = () => { const h = currentHeld(); return h.keys.length + h.buttons.length ? ` Зажато: ${heldText(h.keys, h.buttons)} — отпустить: computer_release.` : ""; };

  // Папка снимков — своя, с неугадываемым именем (mkdtemp, 0700 на Linux и macOS): в общей
  // /tmp папку с предсказуемым именем мог заранее создать другой пользователь и читать
  // снимки экрана или подложить ссылку вместо файла (аудит 03.12.2026).
  let shots = dir;
  const shotsDir = () => {
    if (!shots) shots = mkdtempSync(join(tmpdir(), "liver-screen-"));
    else mkdirSync(shots, { recursive: true });
    return shots;
  };

  // Курсор мыши на снимке — по умолчанию (владелец, 16.12.2026: «мышку должно быть видно»);
  // cursor: false — без него. Рисует драйвер: Windows — значок курсора системы, macOS —
  // screencapture -C, Linux — стрелка в точке курсора (import сам курсор не снимает).
  async function shoot(rect, max, cursor = true) {
    const dir = shotsDir();
    const path = join(dir, `shot-${++seq}.png`);
    const [ow, oh] = fit(rect.w, rect.h, max);
    try {
      const r = await driver.call({ op: "screenshot", path, x: rect.x, y: rect.y, w: rect.w, h: rect.h, ow, oh, maxW: max.w, maxH: max.h, cursor });
      return { image: readFileSync(path), ow: r.ow ?? ow, oh: r.oh ?? oh, cx: r.cx, cy: r.cy };
    } finally { rmSync(path, { force: true }); }
  }

  let windows = []; // последний список окон: номер → { id, title, app }
  // Последнее окно агента (номер окна системы): названное снимком window, окно под точкой
  // прошедшего действия мыши или окно в фокусе, когда прошли клавиши. Его выводят вперёд перед
  // клавишами, если в фокусе окно администратора (UIPI, Windows). computer_done и остановка
  // владельцем его забывают.
  let lastWindow = null;

  const monitorOf = (screens, r) => {
    const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
    const i = screens.findIndex((s) => cx >= s.x && cx < s.x + s.w && cy >= s.y && cy < s.y + s.h);
    return i < 0 ? null : i + 1;
  };

  async function listWindows() {
    const info = await driver.call({ op: "screens" });
    const found = (await driver.call({ op: "windows" })).windows ?? [];
    windows = found.map((w) => ({ id: String(w.id), title: String(w.title ?? ""), app: String(w.app ?? "") }));
    if (!found.length) return { text: "Открытых окон с заголовком не нашёл." };
    const lines = found.map((w, i) => {
      const m = monitorOf(info.screens ?? [], w);
      return `${i + 1}. ${w.app ? `${w.app} — ` : ""}«${String(w.title).slice(0, 120)}»${m ? `, монитор ${m}` : ""} (${w.w}×${w.h})`;
    });
    return { text: `Окна (сверху — ближние к тебе, где система это сообщает):\n${lines.join("\n")}\nПосмотреть одно — computer_screenshot с window: номер.` };
  }

  async function screenshot({ screen, region, window: win, cursor: withCursor } = {}) {
    const mouse = withCursor !== false;
    const info = await driver.call({ op: "screens" });
    const screens = info.screens ?? [];
    if (!screens.length) throw new Error("не вижу ни одного монитора");
    if (win !== undefined && win !== null && !region) {
      const n = num(win, "window");
      const want = windows[n - 1];
      if (!want) throw new Error(windows.length ? `окна ${n} нет в последнем списке: их ${windows.length}` : "сначала computer_windows: номер окна — из списка");
      // Окно могли сдвинуть после списка: границы — свежие, по тому же окну.
      const now = ((await driver.call({ op: "windows" })).windows ?? []).find((w) => String(w.id) === want.id);
      if (!now) throw new Error(`окно «${want.title}» закрылось или спрятано — computer_windows снова`);
      // Только видимая часть рабочего стола: окно может заходить за край.
      const x0 = Math.min(...screens.map((s) => s.x)), y0 = Math.min(...screens.map((s) => s.y));
      const x1 = Math.max(...screens.map((s) => s.x + s.w)), y1 = Math.max(...screens.map((s) => s.y + s.h));
      const x = Math.max(x0, now.x), y = Math.max(y0, now.y);
      const bounds = { x, y, w: Math.min(x1, now.x + now.w) - x, h: Math.min(y1, now.y + now.h) - y };
      if (bounds.w < 4 || bounds.h < 4) throw new Error(`окно «${want.title}» за пределами экрана`);
      const shot = await shoot(bounds, FULL_MAX, mouse);
      last = { index: last?.index ?? Math.max(0, screens.findIndex((s) => s.primary)), bounds, k: shot.ow / bounds.w, window: want.title };
      lastWindow = want.id;
      return { image: shot.image, text: `Окно ${n}: ${want.app ? `${want.app} — ` : ""}«${want.title}», снимок ${shot.ow}×${shot.oh}; координаты computer_* — по этому снимку. Перекрыто другими окнами — на снимке то, что сверху.` };
    }
    if (region) {
      if (!last) throw new Error("сначала полный снимок: фрагмент берётся из него");
      const r = { x: num(region.x, "region.x"), y: num(region.y, "region.y"), w: num(region.width, "region.width"), h: num(region.height, "region.height") };
      if (r.w < 4 || r.h < 4) throw new Error("фрагмент слишком маленький");
      const abs = { x: last.bounds.x + Math.round(r.x / last.k), y: last.bounds.y + Math.round(r.y / last.k), w: Math.round(r.w / last.k), h: Math.round(r.h / last.k) };
      const shot = await shoot(abs, ZOOM_MAX, mouse);
      const zoom = shot.ow / r.w;
      return { image: shot.image, text: `Увеличенный фрагмент (${r.x}, ${r.y}) – (${r.x + r.w}, ${r.y + r.h}) последнего снимка, крупнее в ${zoom.toFixed(1)} раза. Координаты для кликов — по полному снимку, не по этому фрагменту.` };
    }
    if (String(screen ?? "").trim().toLowerCase() === "all") {
      // Все мониторы одной картинкой: общий прямоугольник рабочего стола. Кликать можно и по
      // ней (координаты пересчитываются так же), но мельче — для работы лучше один монитор.
      const x = Math.min(...screens.map((s) => s.x)), y = Math.min(...screens.map((s) => s.y));
      const bounds = { x, y, w: Math.max(...screens.map((s) => s.x + s.w)) - x, h: Math.max(...screens.map((s) => s.y + s.h)) - y };
      const shot = await shoot(bounds, FULL_MAX, mouse);
      const k = shot.ow / bounds.w;
      last = { index: last?.index ?? Math.max(0, screens.findIndex((s) => s.primary)), bounds, k, all: true };
      const where = screens.map((s, i) => `${i + 1}${s.primary ? " (основной)" : ""}: (${Math.round((s.x - x) * k)}, ${Math.round((s.y - y) * k)}) – (${Math.round((s.x + s.w - x) * k)}, ${Math.round((s.y + s.h - y) * k)})`);
      return { image: shot.image, text: `Все мониторы (${screens.length}) одной картинкой ${shot.ow}×${shot.oh}; где какой: ${where.join("; ")}. Координаты computer_* — по этой картинке. Для точной работы — снимок одного монитора (screen: номер), мелкое — region.` };
    }
    let index = screen === undefined || screen === null ? (last?.index ?? screens.findIndex((s) => s.primary)) : num(screen, "screen") - 1;
    if (index < 0) index = 0;
    if (!screens[index]) throw new Error(`монитора ${index + 1} нет: их ${screens.length}`);
    const bounds = screens[index];
    const shot = await shoot(bounds, FULL_MAX, mouse);
    last = { index, bounds, k: shot.ow / bounds.w };
    const cx = shot.cx ?? info.cx;
    const cy = shot.cy ?? info.cy;
    const inside = cx >= bounds.x && cx < bounds.x + bounds.w && cy >= bounds.y && cy < bounds.y + bounds.h;
    const others = screens.map((s, i) => (i === index ? null : `${i + 1} (${s.w}×${s.h}${s.primary ? ", основной" : ""})`)).filter(Boolean);
    return {
      image: shot.image,
      text: [
        `Монитор ${index + 1} из ${screens.length}${bounds.primary ? " (основной)" : ""}: снимок ${shot.ow}×${shot.oh}, координаты для computer_* — в его пикселях.`,
        inside ? `Курсор: (${Math.round((cx - bounds.x) * last.k)}, ${Math.round((cy - bounds.y) * last.k)}).` : "Курсор на другом мониторе.",
        others.length ? `Другие мониторы: ${others.join(", ")} — computer_screenshot со screen.` : "",
      ].filter(Boolean).join(" "),
    };
  }

  function toScreen(x, y) {
    if (!last) throw new Error("сначала computer_screenshot: координаты считаются по снимку");
    const px = num(x, "x");
    const py = num(y, "y");
    const w = Math.round(last.bounds.w * last.k);
    const h = Math.round(last.bounds.h * last.k);
    if (px < 0 || py < 0 || px > w || py > h) throw new Error(`точка (${px}, ${py}) вне снимка ${w}×${h}`);
    return { x: last.bounds.x + Math.min(last.bounds.w - 1, Math.round(px / last.k)), y: last.bounds.y + Math.min(last.bounds.h - 1, Math.round(py / last.k)) };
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

  /** Плавный путь к точке и зажатые клавиши — в команду драйвера. */
  async function human(op, args, target) {
    const held = currentHeld().keys;
    forbidCtrlEsc(parseModifiers(args.modifiers), held);
    // Уже зажатое computer_hold не нажимать и не отпускать заново: после действия оно
    // должно остаться зажатым.
    const mods = parseModifiers(args.modifiers).filter((m) => !held.some((k) => MODIFIER_NAMES[k] === m));
    const from = await cursorNow();
    const out = { ...op, stepMs: 8 };
    if (driver.reportsForeground) out.tolerance = PLACE_TOLERANCE_PX;
    if (mods.length) out.mods = mods;
    if (from) out.path = humanPath(from, target, { rand }).points.flat();
    return out;
  }

  async function finish(args, done) {
    if (args.screenshot === false) return { text: done };
    await wait(SETTLE_MS);
    const shot = await screenshot();
    return { image: shot.image, text: `${done} ${shot.text}` };
  }

  // Ввод, который Windows не пропустит (UIPI), — понятный отказ агенту, а не «Клик (x, y)».
  // Спрашивает только драйвер, который умеет (computer-win.ps1); не ответил — ввод идёт как
  // обычно, а промах курсора всё равно заметит сверка ниже.
  async function foreground() {
    if (!driver.reportsForeground) return null;
    try { return await call({ op: "foreground" }); } catch (error) {
      if (error.stopped) throw error;
      warn(`окно в фокусе не узнать: ${error.message}`);
      return null;
    }
  }
  // Окно, куда идёт ввод: под точкой мыши (point — настоящие пиксели) или последнее окно агента.
  async function inputTarget(point) {
    const op = point ? { op: "target", x: point.x, y: point.y } : lastWindow ? { op: "target", window: lastWindow } : null;
    if (!op) return null;
    try { return (await call(op))?.target ?? null; } catch (error) {
      if (error.stopped) throw error;
      warn(`окно для ввода не узнать: ${error.message}`);
      return null;
    }
  }
  // В фокусе окно администратора, а ввод — в другое окно не выше нашего: сначала вывести его
  // вперёд (focusPlan) и проверить, что фокус правда перешёл (focusMoved); иначе честный отказ.
  // С окном администратора ничего не делается: ни ввода, ни переключения на него.
  // point — точка мыши (настоящие пиксели); atCursor — мышь там, где курсор: его место читается,
  // только если ввод упёрся в окно администратора (сдвиг мыши в игре не ждёт лишних вопросов).
  async function assertInputReaches(point = null, { atCursor = false } = {}) {
    const f = await foreground();
    if (!f) return;
    if (!inputBlocked(f.self, f.fg)) {
      // Мышь — окно под точкой (клик мог перевести фокус туда), клавиши — окно в фокусе.
      const used = point ? await inputTarget(point) : f.fg;
      if (rememberable(f.self, used)) lastWindow = String(used.id);
      return;
    }
    const target = await inputTarget(point ?? (atCursor && driver.reportsForeground ? await cursorNow() : null));
    if (focusPlan(f.self, f.fg, target) !== "raise") throw new Error(inputBlockedText(leaseTr(), f.fg));
    let moved = false;
    try { moved = (await call({ op: "raise", window: String(target.id) }))?.moved === true; } catch (error) {
      if (error.stopped) throw error;
      warn(`окно не вывести вперёд: ${error.message}`);
    }
    const after = moved ? await foreground() : null;
    if (!after || !focusMoved(after.self, after.fg, target)) throw new Error(raiseFailedText(leaseTr(), f.fg, target));
    lastWindow = String(target.id);
  }
  // Курсор не дошёл до точки (Windows отказала или молча не сдвинула): почему — по окну в фокусе.
  async function notReached(args) {
    const f = await foreground();
    // Курсор не встал, а процесс окна закрыт для нас — вероятно, оно и мешает: сказать об этом.
    if (f && (inputBlocked(f.self, f.fg) || f.fg?.denied === true)) return new Error(inputBlockedText(leaseTr(), f.fg));
    return new Error(leaseText("computer.input.missed", { x: args.x, y: args.y }));
  }

  // checked — проверка уже была (печать кусками); point — куда идёт мышь (настоящие пиксели);
  // atCursor — мышь там, где курсор (кнопка, сдвиг).
  async function act(op, args, done, { checked = false, point = null, atCursor = false } = {}) {
    if (!checked) await assertInputReaches(point, { atCursor });
    try { await call(op); } catch (error) {
      if (error.noPlace) throw await notReached(args);
      throw error;
    }
    return finish(args, done);
  }

  /** Сдвиг мыши dx, dy (duration_ms — плавно) → команда драйвера. */
  function moveByOp(a, where = "") {
    const dx = Math.round(num(a.dx, `${where}dx`)), dy = Math.round(num(a.dy, `${where}dy`));
    if (Math.abs(dx) > MAX_DELTA || Math.abs(dy) > MAX_DELTA) throw new Error(`${where}dx, dy: не больше ${MAX_DELTA} за раз`);
    if (!dx && !dy) throw new Error(`${where}dx, dy: оба ноль — сдвигать нечего`);
    const want = a.duration_ms === undefined || a.duration_ms === null ? 0 : Math.round(num(a.duration_ms, `${where}duration_ms`));
    if (want < 0 || want > MAX_MOVE_MS) throw new Error(`${where}duration_ms: от 0 до ${MAX_MOVE_MS}`);
    const { steps, stepMs, ms } = relativeSteps(dx, dy, want, { rand });
    return { op: { op: "moveBy", dx, dy, steps, stepMs }, ms };
  }

  /** Шаги computer_sequence → план [{ op } | { wait }]; всё проверено до первого нажатия. */
  function sequencePlan(actions) {
    if (!Array.isArray(actions) || !actions.length) throw new Error("actions: список шагов");
    if (actions.length > MAX_SEQ_STEPS) throw new Error(`actions: не больше ${MAX_SEQ_STEPS} шагов`);
    const held = new Set(currentHeld().keys);
    const plan = [];
    let total = 0;
    actions.forEach((a, i) => {
      const where = `шаг ${i + 1}: `;
      const kind = String(a?.action ?? "");
      const keys = () => { try { return parseKeys(a.keys); } catch (error) { throw new Error(`${where}${error.message}`); } };
      const button = () => { try { return parseButton(a.button) ?? "left"; } catch (error) { throw new Error(`${where}${error.message}`); } };
      const ctrlEsc = (k) => { try { forbidCtrlEsc(k, [...held]); } catch (error) { throw new Error(`${where}${error.message}`); } };
      switch (kind) {
        case "key_down": { const k = keys(); ctrlEsc(k); k.forEach((x) => held.add(normKey(x))); plan.push({ op: { op: "down", keys: k } }); break; }
        case "key_up": { const k = keys(); k.forEach((x) => held.delete(normKey(x))); plan.push({ op: { op: "up", keys: k } }); break; }
        case "key": {
          // Нажать, подержать кадр-другой, отпустить; уже зажатое не трогать.
          const k = keys(); ctrlEsc(k);
          const fresh = k.filter((x) => !held.has(normKey(x)));
          if (!fresh.length) throw new Error(`${where}${k.join("+")} уже зажато`);
          plan.push({ op: { op: "down", keys: fresh } }, { wait: TAP_MS }, { op: { op: "up", keys: fresh } });
          total += TAP_MS;
          break;
        }
        case "mouse_down": plan.push({ op: { op: "down", button: button() } }); break;
        case "mouse_up": plan.push({ op: { op: "up", button: button() } }); break;
        case "click": { const b = button(); plan.push({ op: { op: "down", button: b } }, { wait: TAP_MS }, { op: { op: "up", button: b } }); total += TAP_MS; break; }
        case "move_by": { const { op, ms } = moveByOp(a, where); plan.push({ op }); total += ms; break; }
        case "wait": {
          const ms = Math.round(num(a.ms, `${where}ms`));
          if (ms < 0) throw new Error(`${where}ms: не меньше 0`);
          plan.push({ wait: ms }); total += ms;
          break;
        }
        default: throw new Error(`${where}action — key_down, key_up, key, mouse_down, mouse_up, click, move_by или wait`);
      }
    });
    if (total > MAX_SEQ_MS) throw new Error(`паузы и сдвиги серии вместе — ${total} мс, можно до ${MAX_SEQ_MS}`);
    return plan;
  }

  /** Шаг не удался — ничего не оставлять зажатым. */
  async function releaseAfterFailure(error) {
    if (!error.stopped) { try { await call({ op: "up", all: true }); } catch (releaseError) { warn(`после сбоя зажатое не отпущено: ${releaseError.message}`); } }
    throw error;
  }

  async function run(tool, args) {
      switch (tool) {
        case "computer_screenshot": return screenshot(args);
        case "computer_windows": return listWindows();
        case "computer_click": {
          const p = toScreen(args.x, args.y);
          const button = ["left", "right", "middle"].includes(args.button) ? args.button : "left";
          const with_ = modsNote(args);
          return act(await human({ op: "click", ...p, button, count: args.double ? 2 : 1 }, args, p), args, `${args.double ? "Двойной клик" : "Клик"} (${args.x}, ${args.y})${with_}.`, { point: p });
        }
        case "computer_move": {
          const p = toScreen(args.x, args.y);
          return act(await human({ op: "move", ...p }, args, p), args, `Мышь в (${args.x}, ${args.y})${modsNote(args)}.`, { point: p });
        }
        case "computer_drag": {
          const from = toScreen(args.x, args.y);
          const to = toScreen(args.to_x, args.to_y);
          const op = await human({ op: "drag", x: from.x, y: from.y, toX: to.x, toY: to.y }, args, from);
          // С зажатой кнопкой рука идёт медленнее и аккуратнее.
          op.dragPath = humanPath(from, to, { rand, slow: 1.4 }).points.flat();
          return act(op, args, `Перетащил (${args.x}, ${args.y}) → (${args.to_x}, ${args.to_y})${modsNote(args)}.`, { point: from });
        }
        case "computer_scroll": {
          const clicks = Math.max(-50, Math.min(50, Math.trunc(num(args.amount, "amount"))));
          if (!clicks) throw new Error("amount: не ноль");
          const p = toScreen(args.x, args.y);
          return act(await human({ op: "scroll", ...p, clicks }, args, p), args, `Прокрутка ${clicks > 0 ? "вниз" : "вверх"} на ${Math.abs(clicks)}${modsNote(args)}.`, { point: p });
        }
        case "computer_type": {
          const text = String(args.text ?? "");
          if (!text) throw new Error("text: пусто");
          if (text.length > MAX_TEXT) throw new Error(`text: не больше ${MAX_TEXT} знаков за раз`);
          // Кусками по TYPE_CHUNK отдельными командами: между ними защита владельца (Linux и
          // macOS) сверяет мышь, и длинная печать не держит его без ответа минуту.
          const chars = [...text];
          await assertInputReaches();
          for (let i = 0; i + TYPE_CHUNK < chars.length; i += TYPE_CHUNK) {
            await call({ op: "type", text: Buffer.from(chars.slice(i, i + TYPE_CHUNK).join(""), "utf8").toString("base64") });
          }
          const tail = chars.slice(Math.floor((chars.length - 1) / TYPE_CHUNK) * TYPE_CHUNK).join("");
          return act({ op: "type", text: Buffer.from(tail, "utf8").toString("base64") }, args, `Напечатал ${text.length} зн.`, { checked: true });
        }
        case "computer_key": {
          const keys = parseKeys(args.keys);
          forbidCtrlEsc(keys, currentHeld().keys);
          return act({ op: "keys", keys }, args, `Нажал ${keys.join("+")}.`);
        }
        case "computer_move_by": {
          const { op, ms } = moveByOp(args);
          return act(op, args, `Мышь сдвинута на (${op.dx}, ${op.dy})${ms ? ` за ${ms} мс` : ""}.${heldNote()}`, { atCursor: true });
        }
        case "computer_hold": {
          const keys = args.keys === undefined || args.keys === null || args.keys === "" ? [] : parseKeys(args.keys);
          const button = parseButton(args.button);
          if (!keys.length && !button) throw new Error("нужно keys (клавиши через +) и/или button (left, right, middle)");
          forbidCtrlEsc(keys, currentHeld().keys);
          const what = heldText(keys, button ? [button] : []);
          const down = { op: "down", ...(keys.length ? { keys } : {}), ...(button ? { button } : {}) };
          if (args.duration_ms === undefined || args.duration_ms === null) {
            return act(down, args, `Зажал ${what}: держится, пока не отпустишь (computer_release) или не вызовешь computer_done; само отпустится через 30 с без действий или когда владелец заберёт управление.${heldNote().replace(" — отпустить: computer_release.", ".")}`, { atCursor: Boolean(button) });
          }
          const ms = Math.round(num(args.duration_ms, "duration_ms"));
          if (ms < 1 || ms > MAX_HOLD_MS) throw new Error(`duration_ms: от 1 до ${MAX_HOLD_MS}`);
          // Отпустить только то, что зажал этот вызов: зажатое раньше остаётся.
          const before = currentHeld();
          const up = { op: "up", keys: keys.filter((k) => !before.keys.includes(normKey(k))), ...(button && !before.buttons.includes(button) ? { button } : {}) };
          await assertInputReaches(null, { atCursor: Boolean(button) });
          await call(down);
          await wait(ms);
          await call(up).catch(releaseAfterFailure);
          return finish(args, `Подержал ${what} ${(ms / 1000).toLocaleString("ru-RU")} с и отпустил.${heldNote()}`);
        }
        case "computer_release": {
          const keys = args.keys === undefined || args.keys === null || args.keys === "" ? [] : parseKeys(args.keys);
          const button = parseButton(args.button);
          const all = !keys.length && !button;
          const was = currentHeld();
          await call(all ? { op: "up", all: true } : { op: "up", ...(keys.length ? { keys } : {}), ...(button ? { button } : {}) });
          const freed = all ? heldText(was.keys, was.buttons) : heldText(keys, button ? [button] : []);
          return finish(args, `${all && !freed ? "Ничего не было зажато." : `Отпустил ${all ? "всё: " : ""}${freed}.`}${heldNote()}`);
        }
        case "computer_sequence": {
          const plan = sequencePlan(args.actions);
          // Серия только из отпусканий — как computer_release: пробуется всегда.
          // Мышь в серии (кнопка, сдвиг) — окно под курсором, только клавиши — последнее окно агента.
          const mouse = plan.some((step) => step.op && (step.op.button || step.op.op === "moveBy") && step.op.op !== "up");
          if (plan.some((step) => step.op && step.op.op !== "up")) await assertInputReaches(null, { atCursor: mouse });
          try {
            for (const step of plan) {
              if (step.wait !== undefined) await wait(step.wait);
              else await call(step.op);
            }
          } catch (error) { await releaseAfterFailure(error); }
          return finish(args, `Серия из ${args.actions.length} шагов выполнена.${heldNote()}`);
        }
        case "computer_done": {
          lastWindow = null;
          const had = anyHeld();
          const r = await call({ op: "release" });
          return { text: `Готово: ${had ? "зажатое отпущено, " : ""}мышь и клавиатура снова у владельца.`, stopped: r?.stopped === true };
        }
        default: throw new Error(`неизвестный инструмент ${tool}`);
      }
  }

  // ownerAt() — когда владелец последний раз писал этому агенту (мс): после Ctrl+Esc пропускает
  // только того, кому он написал позже (аренда «владелец», console-core/computer-lease.mjs).
  lease?.useIdleReader(ownerIdle);
  const ownerMessageAt = () => { try { const at = ownerAt(); return Number.isFinite(at) ? at : null; } catch { return null; } };
  // Резерв (computer_reserve): раз в keepMs напоминание драйверу — плашка и защита владельца
  // не гаснут; владелец забрал управление — аренда ему, обёртка помнит остановку (onStopped).
  let keepTimer = null;
  let reservedUntil = 0;
  let reserveInput = "keys";
  const stopKeep = () => { if (keepTimer) { clearInterval(keepTimer); keepTimer = null; } reservedUntil = 0; };
  // Владелец забрал управление (событие помощника, STOPPED в ответе, «закончил» после
  // остановки). Порядок — сначала то, что останавливает скрипты агента: метка без замка (команда
  // для скриптов сразу отвечает «пауза»), потом аренда владельцу — повторять, пока не выйдет
  // (замок занят, диск занят), — потом обёртка (onStopped) помнит остановку до нового сообщения.
  // Остановка переживает перезапуск процесса (роутера, сессии, моста): метка stopped-<агент>
  // в каталоге аренды остаётся, пока агента снова не пустят, — с неё и начинаем.
  const marked = (() => { try { return lease?.stoppedSince?.() ?? null; } catch { return null; } })();
  let stopSeen = Number.isFinite(marked);
  let stopAt = Number.isFinite(marked) ? marked : 0;
  let retryTimer = null;
  let closed = false;
  const giveToOwner = () => {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (!lease || closed) return;
    // Замок ждём недолго: это в обработчике события, повтор — по таймеру.
    try { lease.ownerTook({ timeoutMs: 250 }); } catch {
      retryTimer = setTimeout(giveToOwner, retryMs);
      retryTimer.unref?.();
    }
  };
  const ownerTookOver = async () => {
    lastWindow = null;
    const first = !stopSeen;
    stopSeen = true;
    if (first) stopAt = Date.now();
    stopKeep();
    // Метка и память обёртки — то, что держит остановку после перезапуска: их сбой не молчит.
    try { lease?.markStopped(); } catch (error) { warn(`метка «владелец забрал управление» не записана: ${error.message}`); }
    giveToOwner();
    if (first) { try { await onStopped(); } catch (error) { warn(`остановка не сохранена обёрткой: ${error?.message ?? error}`); } }
  };
  // Пока аренда моя (и весь резерв) — помощника от простоя не закрывать.
  driver.keepWhile?.(() => lease?.mine?.() === true);
  driver.onEvent?.((event) => { if (event?.event === "STOPPED") ownerTookOver().catch(() => {}); });
  async function keepAlive() {
    if (now() >= reservedUntil) { stopKeep(); return; }
    try { await call({ op: "keep", input: reserveInput }); } catch (error) { if (error.stopped) await ownerTookOver(); }
  }
  const leaseTr = () => translator(env.AGENT_CONSOLE_LANG || (() => { try { return readLanguage(env); } catch { return null; } })() || FALLBACK);
  const leaseText = (key, params) => leaseTr()(key, params);

  return {
    async call(tool, args = {}) {
      // Аренда компьютера: кто держит — тот и работает (console-core/computer-lease.mjs).
      await lease?.checkOwner().catch(() => false);
      if (tool === "computer_status") return { text: lease ? lease.status() : leaseText("computer.lease.off") };
      if (tool === "computer_wait") return { text: lease ? lease.wait() : leaseText("computer.lease.off") };
      if (tool === "computer_reserve") {
        const minutes = Number(args.minutes);
        if (!Number.isFinite(minutes) || minutes < 1 || minutes > MAX_RESERVE_MIN) throw new Error(leaseText("computer.lease.reserve_minutes", { max: MAX_RESERVE_MIN }));
        const input = args.input === undefined || args.input === null || args.input === "" ? "keys" : String(args.input);
        if (input !== "keys" && input !== "mouse") throw new Error(leaseText("computer.lease.reserve_input"));
        if (!lease) throw new Error(leaseText("computer.lease.off"));
        if (stopSeen) throw Object.assign(new Error(STOPPED_TEXT), { stopped: true });
        const { holder, undo } = lease.reserve(minutes, { task: args.task, ownerAt: ownerMessageAt(), input });
        try { await call({ op: "keep", input }); } catch (error) {
          if (error.stopped) { await ownerTookOver(); throw error; }
          // Первое напоминание не прошло — резерва нет: аренда как была, ждущие не обмануты.
          try { undo(); } catch { /* каталог недоступен — истечёт сам */ }
          if (error.noStopKey) throw new Error(leaseText("computer.lease.reserve_no_stop_key", { reason: leaseText(`computer.lease.stop_key_${["none", "start", "shortcut"].includes(error.noStopKey) ? error.noStopKey : "none"}`) }));
          throw error;
        }
        reservedUntil = Date.parse(holder.reservedUntil);
        reserveInput = input;
        if (!keepTimer) { keepTimer = setInterval(() => { keepAlive().catch(() => {}); }, keepMs); keepTimer.unref?.(); }
        const until = new Date(reservedUntil);
        return { text: lease.reservedText(until, minutes) };
      }
      if (tool === "computer_done") {
        stopKeep();
        // Компьютер у другого агента — его ввод не трогать: отпускать здесь нечего.
        if (!stopSeen && lease?.other()) return { text: leaseText("computer.lease.not_mine") };
        let result = null;
        try { result = await run(tool, args); } finally {
          // Владелец нажал Ctrl+Esc до «закончил» — компьютер его, а не следующего в очереди.
          if (stopSeen || result?.stopped) await ownerTookOver(); else lease?.release("done");
        }
        const { stopped: _drop, ...answer } = result;
        return answer;
      }
      // Остановлен владельцем и не снято его новым сообщением (resume) — не действовать.
      if (stopSeen) throw Object.assign(new Error(STOPPED_TEXT), { stopped: true });
      lease?.acquire({ ownerAt: ownerMessageAt(), ...(tool === "computer_screenshot" ? { task: args.task } : {}) });
      try {
        return await run(tool, args);
      } catch (error) {
        // Владелец забрал управление — компьютер его, а не следующего агента: аренда «владелец».
        if (error.stopped) await ownerTookOver();
        throw error;
      }
    },
    /** Владелец снова попросил: снять остановку, ввод до этой минуты перехватом не считать. */
    /**
     * after — когда пришло сообщение владельца, ради которого снимается остановка (мс). Пришло
     * раньше остановки — не снимать: владелец остановил агента уже после него. → снята ли.
     */
    async resume({ after = null } = {}) {
      // Время сообщения не известно (null: роутер перезапущен, сообщения ещё не было) — не снимать.
      if (!Number.isFinite(after)) return false;
      if (stopSeen && after <= stopAt) return false;
      stopSeen = false;
      // Владелец снова пустил — аренду ему больше не отдавать.
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      await driver.call({ op: "resume" });
      return true;
    },
    close() {
      stopKeep();
      // Аренда ещё не отдана владельцу (замок был занят) — последняя попытка перед выходом.
      if (retryTimer) giveToOwner();
      closed = true;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      lease?.close(); driver.close(); if (shots) rmSync(shots, { recursive: true, force: true });
    },
  };
}
