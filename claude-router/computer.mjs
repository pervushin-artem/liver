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
// Драйверы: Windows — computer-win.ps1 (один процесс PowerShell на сессию, ничего ставить
// не нужно); Linux — xdotool и ImageMagick (только X11); macOS — screencapture, sips и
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

import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { FALLBACK, readLanguage, translator } from "../console-core/i18n.mjs";
import { LEASE_IDLE_MS } from "../console-core/computer-lease.mjs";
import { loadConfig } from "../console-core/config.mjs";
import { configPath } from "../console-core/paths.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs"; // и не искать программы в текущей папке
import { electronBinary } from "../install/install-desktop.mjs";

const here = dirname(fileURLToPath(import.meta.url));

export const FULL_MAX = { w: 1568, h: 980 };
export const ZOOM_MAX = { w: 1568, h: 1568 };
export const MAX_TEXT = 5000;
// Владелец забрал управление: кнопкой на плашке или сам взял мышь (или её двигала другая
// программа). Роутер закрывает компьютер до его нового сообщения в личке.
export const STOPPED_TEXT = "владелец забрал управление компьютером. Не пытайся снова: экран, мышь и клавиатура закрыты до его нового сообщения в этом чате. Напиши ему, на чём остановился и что осталось.";

/** Что сказать агенту о компьютере: как владелец видит работу и как забирает управление. */
export function computerInstructions(platform = process.platform) {
  const how = platform === "win32"
    ? "Пока ты работаешь, у владельца мышь и клавиатура не действуют, на экране синяя плашка и синий курсор; закончил — сразу computer_done. Владелец может забрать управление Ctrl+Esc"
    : "Пока ты работаешь, владелец видит синюю рамку и плашку (или уведомление); закончил — сразу computer_done. Владелец забирает управление Ctrl+Esc или просто двинув мышь";
  const mac = platform === "darwin" ? " На Mac игры могут не видеть computer_move_by." : "";
  return `Компьютер владельца: экран, мышь, клавиатура — только по его просьбе. Начни с computer_screenshot, координаты — по последнему снимку. Смотри туда, где работаешь: мониторов несколько — сначала screen: "all" (все разом, мельче), потом нужный монитор или одно окно (computer_windows → window), мелкое — через region. Клавиши — любые и любые сочетания (ctrl+c, ctrl+v, ctrl+z, alt+tab, win+left…)", кроме Ctrl+Esc". Зажать Shift, Ctrl, Alt или Win на время клика, перетаскивания или прокрутки — параметр modifiers (например, перетащить окно с зажатым shift, ctrl+клик для выбора нескольких). Игры и всё, где важно время: computer_hold — нажать и держать клавишу или кнопку мыши (держится, пока смотришь снимки и делаешь другое; отпустить — computer_release), computer_move_by — сдвиг мыши на dx, dy (поворот камеры в игре: игры не видят, куда поставлен курсор), computer_sequence — несколько действий одним вызовом без снимков между ними.${mac} Всё зажатое отпускается само по computer_done, через 30 секунд без действий и когда владелец забирает управление. Компьютер один на всех агентов панели: первое действие занимает его за тобой (в первом computer_screenshot укажи task — коротко, что делаешь: это видят другие агенты), computer_done освобождает, ${Math.round(LEASE_IDLE_MS / 60_000)} минуты без действий — освобождается сам. Занят другим агентом — отказ скажет кто, с какого времени и как спросить его самого; не перехватывай: спроси его или встань в очередь computer_wait — панель напишет, когда освободится. Владелец забрал управление у любого агента — компьютер у владельца, пока он 5 минут не трогает мышь и клавиатуру: не начинай, встань в очередь computer_wait (сразу можно, только если после этого владелец написал именно тебе). Кто за компьютером сейчас — computer_status. Долгая работа, где ввод шлют твои скрипты (час и больше): computer_reserve с minutes, task и input ("mouse", если скрипты водят мышью, иначе "keys") → скрипты перед каждым вводом проверяют команду из ответа (код 0 — можно, 3 — пауза) → computer_done в конце; не держи компьютер действиями «для поддержки». ${how} — тогда компьютер закрыт до его нового сообщения: не пытайся снова, напиши, на чём остановился.`;
}
const SETTLE_MS = 700;

export const COMPUTER_TOOLS = ["computer_screenshot", "computer_windows", "computer_click", "computer_move", "computer_drag", "computer_scroll", "computer_type", "computer_key", "computer_move_by", "computer_hold", "computer_release", "computer_sequence", "computer_done", "computer_status", "computer_wait", "computer_reserve"];
/** Не трогают экран и ввод: ни аренды, ни проверки остановки владельцем. */
export const LEASE_TOOLS = ["computer_status", "computer_wait"];

// Пределы для игр и удержания: держать клавишу с duration_ms, растянуть сдвиг мыши, серия.
export const MAX_HOLD_MS = 10_000;
export const MAX_MOVE_MS = 5000;
export const MAX_DELTA = 10_000;
export const MAX_SEQ_STEPS = 50;
export const MAX_SEQ_MS = 10_000;
// Резерв для долгой работы своих скриптов (computer_reserve): до 4 часов; плашка и защита
// владельца держатся напоминанием драйверу раз в KEEP_MS (меньше его 30 с простоя).
export const MAX_RESERVE_MIN = 240;
export const KEEP_MS = 10_000;
// Короткое нажатие в серии: игра опрашивает клавиши раз в кадр, нажатие без паузы она пропустит.
const TAP_MS = 50;
const BUTTONS = ["left", "right", "middle"];

// Как владелец забирает управление во время резерва — по системе: на Windows помощник
// перехватывает его настоящий ввод и ловит Ctrl+Esc; на macOS и Linux при input "keys" —
// движение мыши (сверка) или Ctrl+Esc плашки, при "mouse" — только Ctrl+Esc плашки (без плашки
// "mouse" не принимается).
export function reserveStopText(platform = process.platform) {
  return platform === "win32"
    ? "Ctrl+Esc: настоящие мышь и клавиатура владельца на это время перехвачены, ввод твоих скриптов проходит"
    : "при input \"keys\" — движение мыши владельцем или Ctrl+Esc на плашке, при \"mouse\" — только Ctrl+Esc на плашке; без плашки \"mouse\" не принимается";
}
const RESERVE_STOP_TEXT = reserveStopText();

const POINT = { x: { type: "number" }, y: { type: "number" } };
const MODS = { modifiers: { type: "string", description: "клавиши, зажатые на время действия, через +: shift, ctrl, alt, win (на Mac cmd). Например shift — перетащить окно с привязкой, ctrl — выбрать несколько." } };
const AFTER = { screenshot: { type: "boolean", description: "снимок после действия (по умолчанию да)" } };
export const COMPUTER_TOOL_DEFS = [
  { name: "computer_screenshot", description: "Снимок экрана компьютера, на котором ты запущен. Смотри туда, где работаешь, а не на всё подряд: чем меньше область, тем крупнее детали и точнее клики. Порядок: 1) мониторов несколько или не знаешь, где нужное, — screen: \"all\", все мониторы одной картинкой, оглядеться; 2) работаешь в одной программе — window: номер из computer_windows (только это окно) или screen: номер монитора; 3) мелкий текст или плотный интерфейс — region {x, y, width, height}: увеличенный фрагмент последнего снимка, любой, хоть на стыке мониторов. Координаты для остальных computer_* — в пикселях последнего снимка монитора, окна или всех мониторов (не фрагмента). По умолчанию — тот же монитор, что в прошлый раз, сначала основной.",
    inputSchema: { type: "object", properties: { screen: { type: ["number", "string"], description: "номер монитора или \"all\"" }, cursor: { type: "boolean", description: "курсор мыши на снимке (по умолчанию да); false — без курсора, если владелец просит снимок без мышки" }, task: { type: "string", description: "коротко, что ты делаешь за компьютером (до 120 знаков): видно другим агентам, пока компьютер у тебя. Укажи в первом снимке, поменялась задача — в следующем" }, window: { type: "number", description: "номер окна из последнего computer_windows" }, region: { type: "object", properties: { ...POINT, width: { type: "number" }, height: { type: "number" } }, required: ["x", "y", "width", "height"] } } } },
  { name: "computer_windows", description: "Список открытых окон: номер, программа, заголовок, на каком мониторе. Чтобы посмотреть одно окно — computer_screenshot с window: номер. Окно перекрыто другими — на снимке то, что сверху: кликни по его заголовку, чтобы вывести вперёд.",
    inputSchema: { type: "object", properties: {} } },
  { name: "computer_click", description: "Клик мышью в точку последнего снимка. button: left (по умолчанию), right, middle; double — двойной клик.",
    inputSchema: { type: "object", properties: { ...POINT, button: { type: "string", enum: ["left", "right", "middle"] }, double: { type: "boolean" }, ...MODS, ...AFTER }, required: ["x", "y"] } },
  { name: "computer_move", description: "Навести мышь на точку последнего снимка (без клика).", inputSchema: { type: "object", properties: { ...POINT, ...MODS, ...AFTER }, required: ["x", "y"] } },
  { name: "computer_drag", description: "Перетащить левой кнопкой из (x, y) в (to_x, to_y) — точки последнего снимка. С modifiers — с зажатыми клавишами (shift+перетаскивание окна и т. п.).",
    inputSchema: { type: "object", properties: { ...POINT, to_x: { type: "number" }, to_y: { type: "number" }, ...MODS, ...AFTER }, required: ["x", "y", "to_x", "to_y"] } },
  { name: "computer_scroll", description: "Прокрутка колесом над точкой последнего снимка: amount > 0 — вниз, < 0 — вверх, в щелчках колеса (обычно 3–10). С modifiers: ctrl — масштаб, shift — вбок.",
    inputSchema: { type: "object", properties: { ...POINT, amount: { type: "number" }, ...MODS, ...AFTER }, required: ["x", "y", "amount"] } },
  { name: "computer_type", description: "Напечатать текст туда, где сейчас фокус ввода (сначала кликни в поле). Перевод строки — Enter.",
    inputSchema: { type: "object", properties: { text: { type: "string" }, ...AFTER }, required: ["text"] } },
  { name: "computer_key", description: "Нажать клавишу или любое сочетание через +: enter, esc, tab, ctrl+c, ctrl+v, ctrl+z, ctrl+a, ctrl+shift+t, alt+tab, alt+f4, win+r, win+left, f5, pagedown, left. Можно всё, кроме Ctrl+Esc: это кнопка владельца «забрать управление». Зажать клавишу на время клика или перетаскивания — параметр modifiers у тех инструментов; держать дольше (бег в игре) — computer_hold. Игра может не заметить такое мгновенное нажатие — тогда computer_hold с duration_ms 50–100.",
    inputSchema: { type: "object", properties: { keys: { type: "string" }, ...AFTER }, required: ["keys"] } },
  { name: "computer_move_by", description: "Сдвинуть мышь на dx, dy от того места, где она сейчас (вправо и вниз — плюс), без координат снимка; снимок до этого не нужен. Для игр и 3D, где мышь поворачивает камеру: игры читают движение мыши, а не место курсора, поэтому computer_move там не поворачивает. dx, dy — в шагах мыши (на рабочем столе обычно около пикселя, но курсор может пройти больше или меньше из-за скорости указателя); в игре угол поворота зависит от её чувствительности: сделай пробный сдвиг и посмотри снимок. Мышь идёт как рукой — лёгкой дугой, с разгоном и торможением, а не рывком; без duration_ms — за время, как у человека (дальше — дольше), duration_ms — за столько миллисекунд (медленный поворот — больше, быстрый — меньше, до 5000). Навести курсор на точку экрана — computer_move.",
    inputSchema: { type: "object", properties: { dx: { type: "number" }, dy: { type: "number" }, duration_ms: { type: "number", description: "за сколько миллисекунд провести сдвиг (до 5000)" }, ...AFTER }, required: ["dx", "dy"] } },
  { name: "computer_hold", description: "Нажать и держать клавиши и/или кнопку мыши. Без duration_ms — держатся и после ответа: смотри снимки, двигай мышь, жми другое, а отпусти computer_release, когда решишь (бег в игре: computer_hold keys w → снимки, computer_move_by → computer_release keys w). С duration_ms — подержать столько миллисекунд и отпустить (до 10000; короткое нажатие для игры — 50–100). keys — клавиша или несколько через + (w, shift+w, space, ctrl); button — left, right, middle (держать огонь, тянуть). Всё зажатое отпускается само: computer_done, 30 секунд без действий (снимки тоже действия), когда владелец забирает управление. Ctrl вместе с Esc нельзя. На Mac — только shift, ctrl, alt, cmd и левая кнопка.",
    inputSchema: { type: "object", properties: { keys: { type: "string" }, button: { type: "string", enum: BUTTONS }, duration_ms: { type: "number", description: "подержать столько миллисекунд и отпустить (до 10000); без него — держать до computer_release" }, ...AFTER } } },
  { name: "computer_release", description: "Отпустить зажатое computer_hold или computer_sequence: keys и/или button — что именно; без них — всё.",
    inputSchema: { type: "object", properties: { keys: { type: "string" }, button: { type: "string", enum: BUTTONS }, ...AFTER } } },
  { name: "computer_sequence", description: "Серия действий одним вызовом, без снимков и раздумий между ними — когда важна скорость (игры: зажать w, через 800 мс повернуть, отпустить). actions — до 50 шагов, все паузы и сдвиги вместе — до 10 с. Шаги: {action: \"key_down\", keys} и {action: \"key_up\", keys} — нажать и отпустить отдельно; {action: \"key\", keys} — короткое нажатие; {action: \"mouse_down\", button} и {action: \"mouse_up\", button}; {action: \"click\", button} — клик там, где курсор; {action: \"move_by\", dx, dy, duration_ms} — как computer_move_by; {action: \"wait\", ms} — пауза. button по умолчанию left. Не отпущенное в конце остаётся зажатым, как после computer_hold. Шаг не удался — отпускается всё зажатое. Снимок — после всей серии.",
    inputSchema: { type: "object", properties: { actions: { type: "array", maxItems: MAX_SEQ_STEPS, items: { type: "object", properties: { action: { type: "string", enum: ["key_down", "key_up", "key", "mouse_down", "mouse_up", "click", "move_by", "wait"] }, keys: { type: "string" }, button: { type: "string", enum: BUTTONS }, dx: { type: "number" }, dy: { type: "number" }, duration_ms: { type: "number" }, ms: { type: "number" } }, required: ["action"] } }, ...AFTER }, required: ["actions"] } },
  { name: "computer_done", description: "Закончил работу за компьютером — вызови сразу, как задача за экраном выполнена: зажатые клавиши и кнопки отпускаются, владельцу возвращаются мышь и клавиатура, плашка и синий курсор пропадают. Иначе это случится само через 30 секунд без действий. Компьютер освобождается и для других агентов: ждущие получат письмо панели.",
    inputSchema: { type: "object", properties: {} } },
  { name: "computer_status", description: "Кто сейчас за компьютером: свободен, у тебя или у другого агента панели (имя, движок, с какого времени, последнее действие, задача), и кто ждёт в очереди. Экрана не трогает.",
    inputSchema: { type: "object", properties: {} } },
  { name: "computer_wait", description: "Компьютер занят другим агентом — встать в очередь: когда он освободится (computer_done, владелец забрал управление, простой, конец сессии), панель пришлёт тебе письмо «[Панель] Компьютер освободился». Сразу после вызова компьютер не трогай: займись другим или закончи ход.",
    inputSchema: { type: "object", properties: {} } },
  { name: "computer_reserve", description: `Долгая работа, где ввод в программу шлют твои собственные скрипты, а не computer_* (например, скрипт час жмёт клавиши и пишет экран). Держит компьютер за тобой minutes минут (1–240) без действий: не освобождается через 3 минуты простоя, плашка и защита владельца не гаснут через 30 секунд — без computer_move «для поддержки». Ответ даёт команду для твоих скриптов: перед вводом они проверяют её (код 0 — компьютер у тебя, слать можно; 3 — нет: пауза, владелец забрал управление или резерв кончился). Продлить — вызови снова (срок — от сейчас). Конец — computer_done (вызови, как закончишь), срок, владелец забрал управление (${RESERVE_STOP_TEXT}), конец сессии. task — что делаешь (видят другие агенты). input — что шлют скрипты: "keys" (по умолчанию: только клавиши и текст) или "mouse" (водят и мышью).`,
    inputSchema: { type: "object", properties: { minutes: { type: "number", description: "на сколько минут, от 1 до 240" }, task: { type: "string", description: "коротко, что делаешь (до 120 знаков)" }, input: { type: "string", enum: ["keys", "mouse"], description: "keys — скрипты только печатают и жмут клавиши (по умолчанию); mouse — водят и мышью" } }, required: ["minutes"] } },
];

const MODIFIER_NAMES = { shift: "shift", ctrl: "ctrl", control: "ctrl", alt: "alt", option: "alt", win: "win", cmd: "win", super: "win", meta: "win" };

/** "ctrl+shift" → ["ctrl", "shift"]; пусто — []. Неизвестное — ошибка, а не тихий клик без клавиши. */
export function parseModifiers(text) {
  const names = String(text ?? "").split("+").map((k) => k.trim().toLowerCase()).filter(Boolean);
  const out = [];
  for (const n of names) {
    const m = MODIFIER_NAMES[n];
    if (!m) throw new Error(`modifiers: «${n}» — не клавиша-модификатор (shift, ctrl, alt, win)`);
    if (!out.includes(m)) out.push(m);
  }
  return out;
}

const HUMAN_STEP_MS = 8;

/**
 * Путь мыши «как рукой» (просьба владельца 03.12.2026: агент дёргал мышь рывком). Не прямая
 * и не ровная дуга: лёгкий изгиб, медленный старт и подход, быстрая середина, неровная
 * скорость и едва заметное дрожание руки. Время — по закону Фиттса: дальше — дольше, но
 * не пропорционально. Конец — ровно в цели (клик туда, куда просили).
 * → { points: [[x, y], …] (последняя — to), stepMs }.
 */
export function humanPath(from, to, { rand = Math.random, slow = 1 } = {}) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (!Number.isFinite(dist) || dist < 3) return { points: [[to.x, to.y]], stepMs: HUMAN_STEP_MS };
  const ms = (90 + 120 * Math.log2(1 + dist / 25)) * slow * (0.85 + 0.3 * rand());
  const n = Math.max(6, Math.min(160, Math.round(ms / HUMAN_STEP_MS)));
  // Единичные векторы вдоль и поперёк пути.
  const ux = dx / dist, uy = dy / dist, px = -uy, py = ux;
  const bend = (rand() * 2 - 1) * Math.min(0.1 * dist, 60); // изгиб: рука ведёт по дуге от локтя
  const wobble = Math.min(2.5, 0.6 + dist / 400); // дрожание, пиксели
  const f1 = 1.5 + rand() * 2, f2 = 4 + rand() * 4, ph1 = rand() * 6.3, ph2 = rand() * 6.3;
  const speedJitter = 0.04 * (rand() * 2 - 1);
  const points = [];
  for (let i = 1; i <= n; i++) {
    let t = i / n;
    // Неровная скорость: небольшое монотонное искажение времени.
    t = Math.min(1, Math.max(0, t + speedJitter * Math.sin(Math.PI * t) * Math.sin(2 * Math.PI * f1 * t)));
    const s = t * t * t * (10 - 15 * t + 6 * t * t); // минимальный рывок: плавный разгон и торможение
    const env = Math.sin(Math.PI * s);
    const side = bend * 4 * s * (1 - s) + wobble * env * (0.7 * Math.sin(2 * Math.PI * f1 * s + ph1) + 0.3 * Math.sin(2 * Math.PI * f2 * s + ph2));
    const along = 0.6 * wobble * env * Math.sin(2 * Math.PI * f2 * s + ph1);
    const x = Math.round(from.x + dx * s + px * side + ux * along);
    const y = Math.round(from.y + dy * s + py * side + uy * along);
    const prev = points.at(-1);
    if (!prev || prev[0] !== x || prev[1] !== y) points.push([x, y]);
  }
  const last = points.at(-1);
  if (last[0] !== to.x || last[1] !== to.y) points.push([to.x, to.y]);
  return { points, stepMs: HUMAN_STEP_MS };
}

const modsNote = (args) => { const m = parseModifiers(args.modifiers); return m.length ? ` с зажатым ${m.join("+")}` : ""; };

const num = (v, name) => {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name}: нужно число`);
  return n;
};

/**
 * Относительный сдвиг мыши «как рукой» — тем же путём, что humanPath (владелец, 04.12.2026:
 * «не рывком и не по прямой, а как будто человек двигает мышью»): лёгкая дуга, разгон и
 * торможение, дрожание. durationMs — растянуть или сжать на это время; без него — время как
 * у руки (дальше — дольше). → { steps: [dx1, dy1, …] (сумма — ровно dx, dy), stepMs, ms }.
 */
export function relativeSteps(dx, dy, durationMs = 0, { rand = Math.random } = {}) {
  const { points, stepMs: handMs } = humanPath({ x: 0, y: 0 }, { x: dx, y: dy }, { rand });
  const steps = [];
  let px = 0, py = 0;
  for (const [x, y] of points) { steps.push(x - px, y - py); px = x; py = y; }
  const n = points.length;
  if (n === 1) return { steps, stepMs: 0, ms: Math.max(0, durationMs) };
  const stepMs = durationMs > 0 ? Math.max(1, Math.round(durationMs / n)) : handMs;
  return { steps, stepMs, ms: durationMs > 0 ? durationMs : stepMs * n };
}

/** Клавиши через +: ["shift", "w"]; пусто или больше 5 — ошибка. */
function parseKeys(text, field = "keys") {
  const keys = String(text ?? "").split("+").map((k) => k.trim()).filter(Boolean);
  if (!keys.length || keys.length > 5) throw new Error(`${field}: клавиша или сочетание до 5 клавиш через +`);
  return keys;
}

const normKey = (k) => { const n = String(k).trim().toLowerCase(); return n === "control" ? "ctrl" : n === "escape" ? "esc" : n; };

function parseButton(value, field = "button") {
  if (value === undefined || value === null || value === "") return null;
  if (!BUTTONS.includes(value)) throw new Error(`${field}: left, right или middle`);
  return value;
}

export const CTRL_ESC_TEXT = "Ctrl+Esc — кнопка владельца «забрать управление», агенту её нажимать нельзя (и Esc при зажатом Ctrl, и наоборот)";

/** Ctrl и Esc вместе — ни в одном сочетании, ни с учётом уже зажатых клавиш. */
function forbidCtrlEsc(keys, held = []) {
  const all = [...keys, ...held].map(normKey);
  if (all.includes("ctrl") && all.includes("esc")) throw new Error(CTRL_ESC_TEXT);
}

const BUTTON_NAMES = { left: "левая кнопка мыши", right: "правая кнопка мыши", middle: "средняя кнопка мыши" };
const heldText = (keys, buttons) => [...keys, ...[...buttons].map((b) => BUTTON_NAMES[b] ?? b)].join(", ");

/** Зажатое по ответу драйвера: { keys, buttons } или null, если драйвер не сообщил. */
function heldFrom(result) {
  if (!result || (!Array.isArray(result.heldKeys) && !Array.isArray(result.heldButtons))) return null;
  return { keys: [].concat(result.heldKeys ?? []).map(String), buttons: [].concat(result.heldButtons ?? []).map(String) };
}

/**
 * Драйвер-процесс: команды строками JSON на stdin, ответы — строками JSON на stdout.
 * Зажатые клавиши: каждый ответ сообщает, что зажато (heldKeys, heldButtons). Процесс сам
 * отпускает всё при выходе (конец stdin — поэтому close() даёт ему выйти самому, а не
 * убивает сразу). Упал с зажатым — новый процесс отпускает те же клавиши (unstick): их
 * состояние в Windows общее, а не принадлежит процессу.
 */
// Сбой «отпустить всё» не молчит: иначе зажатый агентом модификатор остался бы у владельца без
// следа. В stderr — stdout у MCP-процесса занят протоколом.
const warnDefault = (text) => console.error(`[компьютер] ${text}`);

/**
 * foreground — помощник отвечает на команду foreground (окно в фокусе и уровни целостности,
 * computer-win.ps1): createComputer спрашивает её перед вводом.
 */
export function processDriver(command, { env = process.env, killAfterMs = 3000, warn = warnDefault, foreground = false } = {}) {
  let child = null;
  let nextId = 1;
  let held = { keys: [], buttons: [] };
  const waiting = new Map();
  // События помощника без запроса ({"event":"STOPPED"} — владелец нажал Ctrl+Esc).
  const listeners = new Set();
  const fail = (message) => { for (const w of waiting.values()) w.reject(new Error(message)); waiting.clear(); };
  const start = () => {
    const [bin, ...args] = command;
    const me = spawn(bin, args, { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    child = me;
    let stderr = "";
    me.stderr.on("data", (d) => { stderr = (stderr + d).slice(-2000); });
    me.stdin.on("error", () => {});
    me.on("error", (error) => { if (child === me) child = null; fail(`управление компьютером не запустилось: ${error.message}`); });
    me.on("exit", () => {
      if (child !== me) return;
      child = null;
      fail(`управление компьютером остановилось${stderr.trim() ? `: ${stderr.trim().split("\n").pop()}` : ""}`);
      if (held.keys.length || held.buttons.length) {
        const stuck = held;
        held = { keys: [], buttons: [] };
        try { start(); child.stdin.write(`${JSON.stringify({ op: "unstick", keys: stuck.keys, buttons: stuck.buttons, id: nextId++ })}\n`); } catch (error) { warn(`зажатое не отпущено (${heldText(stuck.keys, stuck.buttons)}): ${error.message}`); }
      }
    });
    createInterface({ input: me.stdout }).on("line", (line) => {
      let msg;
      try { msg = JSON.parse(line.replace(/^\uFEFF/, "")); } catch { return; }
      if (msg && typeof msg.event === "string" && msg.id === undefined) {
        for (const fn of listeners) { try { fn(msg); } catch { /* слушатель сам разберётся */ } }
        return;
      }
      held = heldFrom(msg) ?? held;
      const w = waiting.get(msg.id);
      if (!w) return;
      waiting.delete(msg.id);
      if (msg.ok) w.resolve(msg);
      else if (msg.error === "HUMAN" || msg.error === "STOPPED") w.reject(Object.assign(new Error(STOPPED_TEXT), { stopped: true }));
      // Windows не дала поставить курсор: почему — объясняет createComputer (окно в фокусе).
      else if (msg.error === "NOPLACE") w.reject(Object.assign(new Error("Windows не дала поставить курсор в точку"), { noPlace: true }));
      else w.reject(new Error(msg.error || "ошибка управления компьютером"));
    });
  };
  return {
    reportsForeground: foreground,
    call(op) {
      if (!child) start();
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { waiting.delete(id); reject(new Error("компьютер не ответил за 60 с")); }, 60_000);
        waiting.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
        child.stdin.write(`${JSON.stringify({ ...op, id })}\n`);
      });
    },
    /** Слушать события помощника (владелец забрал управление): fn({ event }). */
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    close() {
      const me = child;
      child = null;
      if (!me) return;
      // Конец stdin — процесс отпускает зажатое и выходит сам; не вышел — убить.
      try { me.stdin.end(); } catch { /* уже нет */ }
      const timer = setTimeout(() => { try { me.kill(); } catch { /* уже нет */ } }, killAfterMs);
      timer.unref?.();
      me.once("exit", () => clearTimeout(timer));
    },
  };
}

function run(bin, args, { input, env } = {}) {
  return new Promise((resolve, reject) => {
    const p = execFile(bin, args, { windowsHide: true, timeout: 30_000, maxBuffer: 4 * 1024 * 1024, ...(env ? { env } : {}) }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(error.code === "ENOENT" ? `нет программы ${bin}` : `${bin}: ${String(stderr || error.message).trim().split("\n").pop()}`));
      } else resolve(String(stdout));
    });
    if (input !== undefined) p.stdin.end(input);
  });
}

// --- Linux (X11): xdotool и ImageMagick ----------------------------------------------
export const WAYLAND_TEXT = "сеанс Wayland: управлять компьютером можно только в сеансе X11. Попроси владельца на экране входа выбрать сеанс «на Xorg» (значок шестерёнки у кнопки входа) и войти заново";

// Переменные графического сеанса. Панель, поднятая автозапуском systemd до входа в рабочий
// стол, их не знает — их знает менеджер служб пользователя (рабочий стол кладёт их туда).
const SESSION_VARS = ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_SESSION_TYPE", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"];
export function graphicalEnv(env = process.env, read = () => execFileSync("systemctl", ["--user", "show-environment"], { encoding: "utf8", timeout: 5000, windowsHide: true })) {
  if (env.DISPLAY || env.WAYLAND_DISPLAY) return env;
  let text = "";
  try { text = read(); } catch { return env; }
  const found = Object.fromEntries(text.split("\n").map((line) => /^([A-Z_]+)=(.*)$/.exec(line.trim())).filter((m) => m && SESSION_VARS.includes(m[1]) && !env[m[1]]).map((m) => [m[1], m[2]]));
  return Object.keys(found).length ? { ...env, ...found } : env;
}
const X_KEYS = { enter: "Return", return: "Return", esc: "Escape", escape: "Escape", tab: "Tab", space: "space", backspace: "BackSpace",
  delete: "Delete", del: "Delete", insert: "Insert", home: "Home", end: "End", pageup: "Prior", pagedown: "Next",
  left: "Left", right: "Right", up: "Up", down: "Down", ctrl: "ctrl", control: "ctrl", shift: "shift", alt: "alt", win: "super", cmd: "super", super: "super", menu: "Menu", printscreen: "Print", capslock: "Caps_Lock" };

export function xKey(name) {
  const n = String(name).trim().toLowerCase();
  if (X_KEYS[n]) return X_KEYS[n];
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(n)) return n.toUpperCase();
  if (/^[a-z0-9]$/.test(n)) return n;
  throw new Error(`неизвестная клавиша: ${name}`);
}

const X_MODS = { shift: "shift", ctrl: "ctrl", alt: "alt", win: "super" };

/** Путь плоским списком [x1, y1, x2, y2, …] — так его одинаково понимают все драйверы. */
const pairs = (flat) => { const out = []; for (let i = 0; i + 1 < (flat?.length ?? 0); i += 2) out.push([flat[i], flat[i + 1]]); return out; };

/**
 * Стрелка курсора для ImageMagick на снимке Linux: import курсор не снимает. Точка — в
 * пикселях вырезанной области; курсор вне её — ничего не рисуем. Белая с чёрной обводкой,
 * как обычный курсор, остриём в точке.
 */
export function cursorArrowArgs(px, py, w, h) {
  if (!Number.isFinite(px) || !Number.isFinite(py) || px < 0 || py < 0 || px >= w || py >= h) return [];
  const shape = [[0, 0], [0, 17], [4, 13], [7, 20], [10, 19], [7, 12], [12, 12]];
  const points = shape.map(([dx, dy]) => `${Math.round(px) + dx},${Math.round(py) + dy}`).join(" ");
  return ["-fill", "white", "-stroke", "black", "-strokewidth", "1", "-draw", `polygon ${points}`];
}

export function linuxDriver({ env = process.env, exec = run, readComm = (pid) => readFileSync(`/proc/${pid}/comm`, "utf8"), warn = warnDefault } = {}) {
  const x = (...args) => exec("xdotool", args);
  const appOf = async (id) => {
    try {
      const pid = Number((await x("getwindowpid", id)).trim());
      return pid > 0 ? String(readComm(pid)).trim() : "";
    } catch { return ""; } // у окна нет _NET_WM_PID
  };
  // Один вызов xdotool на действие: зажать клавиши, провести мышь по пути, действие, отпустить.
  const glide = (path, stepMs) => pairs(path).flatMap(([px, py]) => ["mousemove", String(px), String(py), "sleep", (stepMs / 1000).toFixed(3)]);
  const held = (op) => (op.mods?.length ? op.mods.map((m) => X_MODS[m]).join("+") : null);
  const withMods = (op, middle) => { const m = held(op); return m ? ["keydown", m, ...middle, "keyup", m] : middle; };
  const button = { left: 1, middle: 2, right: 3 };
  // Зажатое computer_hold: имя → keysym; кнопки. Состояние держит X-сервер, поэтому отпускать
  // при любом конце работы (release, остановка, закрытие) — здесь.
  const keysHeld = new Map();
  const buttonsHeld = new Set();
  const heldInfo = () => ({ heldKeys: [...keysHeld.keys()], heldButtons: [...buttonsHeld] });
  // Отпускать в обратном порядке: сначала последнюю нажатую.
  const upArgs = (keys, buttons) => [...[...keys].reverse().flatMap((k) => ["keyup", keysHeld.get(k)]), ...buttons.flatMap((b) => ["mouseup", String(button[b])])];
  const release = async (keys = [...keysHeld.keys()], buttons = [...buttonsHeld]) => {
    keys = keys.filter((k) => keysHeld.has(k));
    buttons = buttons.filter((b) => buttonsHeld.has(b));
    if (!keys.length && !buttons.length) return heldInfo();
    const args = upArgs(keys, buttons);
    keys.forEach((k) => keysHeld.delete(k));
    buttons.forEach((b) => buttonsHeld.delete(b));
    await x(...args);
    return heldInfo();
  };
  return {
    async call(op) {
      // Wayland с XWayland тоже ставит DISPLAY, но xdotool и import видят там только окна
      // X11: снимок выходил чёрным, клики мимо (16.12.2026, аудит систем). Честный отказ.
      if (env.XDG_SESSION_TYPE === "wayland" || (env.WAYLAND_DISPLAY && !env.DISPLAY)) throw new Error(WAYLAND_TEXT);
      if (!env.DISPLAY) throw new Error("нет графического сеанса (DISPLAY)");
      switch (op.op) {
        case "screens": {
          const [w, h] = (await x("getdisplaygeometry")).trim().split(/\s+/).map(Number);
          const loc = Object.fromEntries((await x("getmouselocation", "--shell")).trim().split("\n").map((l) => l.split("=")));
          return { screens: [{ x: 0, y: 0, w, h, primary: true }], cx: Number(loc.X), cy: Number(loc.Y) };
        }
        case "screenshot": {
          let arrow = [];
          if (op.cursor !== false) {
            const loc = Object.fromEntries((await x("getmouselocation", "--shell")).trim().split("\n").map((l) => l.split("=")));
            arrow = cursorArrowArgs(Number(loc.X) - op.x, Number(loc.Y) - op.y, op.w, op.h);
          }
          await exec("import", ["-window", "root", "-crop", `${op.w}x${op.h}+${op.x}+${op.y}`, "+repage", ...arrow, "-resize", `${op.ow}x${op.oh}!`, op.path]);
          return { ow: op.ow, oh: op.oh };
        }
        case "windows": {
          const ids = (await x("search", "--onlyvisible", "--name", ".").catch(() => "")).split(/\s+/).filter(Boolean).slice(0, 60);
          const windows = [];
          for (const id of ids) {
            try {
              const g = Object.fromEntries((await x("getwindowgeometry", "--shell", id)).trim().split("\n").map((l) => l.split("=")));
              const w = Number(g.WIDTH), h = Number(g.HEIGHT);
              if (!(w >= 50 && h >= 30)) continue;
              const title = (await x("getwindowname", id)).trim();
              // Программа окна, как на Windows и Mac: по номеру процесса окна (/proc/<pid>/comm).
              if (title) windows.push({ id, title, app: await appOf(id), x: Number(g.X), y: Number(g.Y), w, h });
            } catch { /* окно закрылось между вызовами */ }
            if (windows.length >= 40) break;
          }
          return { windows };
        }
        case "resume": return {};
        case "release": return release();
        case "down": {
          const keys = [].concat(op.keys ?? []).map((k) => normKey(k)).filter((k) => !keysHeld.has(k));
          const syms = keys.map(xKey); // неизвестная клавиша — ошибка до нажатия чего-либо
          const b = op.button && !buttonsHeld.has(op.button) ? op.button : null;
          if (op.button && !button[op.button]) throw new Error(`неизвестная кнопка: ${op.button}`);
          if (!keys.length && !b) return heldInfo();
          await x(...syms.flatMap((s) => ["keydown", s]), ...(b ? ["mousedown", String(button[b])] : []));
          keys.forEach((k, i) => keysHeld.set(k, syms[i]));
          if (b) buttonsHeld.add(b);
          return heldInfo();
        }
        case "up": return op.all ? release() : release([].concat(op.keys ?? []).map((k) => normKey(k)), op.button ? [op.button] : []);
        case "moveBy": {
          const steps = pairs(op.steps);
          const wait = op.stepMs > 0 ? ["sleep", (op.stepMs / 1000).toFixed(3)] : [];
          await x(...steps.flatMap(([dx, dy], i) => ["mousemove_relative", "--", String(dx), String(dy), ...(i < steps.length - 1 ? wait : [])]));
          return {};
        }
        case "move": await x(...withMods(op, [...glide(op.path, op.stepMs), "mousemove", String(op.x), String(op.y)])); return {};
        case "click": await x(...withMods(op, [...glide(op.path, op.stepMs), "mousemove", String(op.x), String(op.y), "click", "--repeat", String(op.count), String(button[op.button] ?? 1)])); return {};
        case "drag": {
          const along = op.dragPath ? glide(op.dragPath, op.stepMs) : ["mousemove", "--sync", String(op.toX), String(op.toY)];
          await x(...withMods(op, [...glide(op.path, op.stepMs), "mousemove", String(op.x), String(op.y), "mousedown", "1", ...along, "mousemove", String(op.toX), String(op.toY), "mouseup", "1"]));
          return {};
        }
        case "scroll": await x(...withMods(op, [...glide(op.path, op.stepMs), "mousemove", String(op.x), String(op.y), "click", "--repeat", String(Math.abs(op.clicks)), op.clicks > 0 ? "5" : "4"])); return {};
        case "type": {
          // Кусками: 5000 знаков по 12 мс — минута, больше предела одного вызова (30 с).
          const chars = [...Buffer.from(op.text, "base64").toString("utf8")];
          for (let i = 0; i < chars.length; i += TYPE_CHUNK) await x("type", "--delay", "12", "--", chars.slice(i, i + TYPE_CHUNK).join(""));
          return {};
        }
        case "keys": await x("key", "--", op.keys.map(xKey).join("+")); return {};
        default: throw new Error(`неизвестная команда: ${op.op}`);
      }
    },
    // Сессия кончилась — отпустить зажатое (xdotool запускается сразу, ждать ответа не нужно).
    close() { if (env.DISPLAY && (keysHeld.size || buttonsHeld.size)) release().catch((error) => warn(`зажатое не отпущено: ${error.message}`)); },
  };
}

// --- macOS: screencapture, sips, cliclick --------------------------------------------
const MAC_KEYS = { enter: "return", return: "return", esc: "esc", escape: "esc", tab: "tab", space: "space", backspace: "delete", delete: "fwd-delete", del: "fwd-delete",
  home: "home", end: "end", pageup: "page-up", pagedown: "page-down", left: "arrow-left", right: "arrow-right", up: "arrow-up", down: "arrow-down" };
const MAC_MODS = { ctrl: "ctrl", control: "ctrl", shift: "shift", alt: "alt", option: "alt", cmd: "cmd", win: "cmd", super: "cmd" };

export function macKeys(keys) {
  const names = keys.map((k) => String(k).trim().toLowerCase());
  const mods = names.slice(0, -1).map((m) => { if (!MAC_MODS[m]) throw new Error(`неизвестная клавиша: ${m}`); return MAC_MODS[m]; });
  const last = names.at(-1);
  let press;
  if (MAC_KEYS[last]) press = `kp:${MAC_KEYS[last]}`;
  else if (/^f([1-9]|1[0-6])$/.test(last)) press = `kp:${last}`;
  else if (/^[a-z0-9]$/.test(last)) press = `t:${last}`;
  else throw new Error(`неизвестная клавиша: ${last}`);
  return [...(mods.length ? [`kd:${mods.join(",")}`] : []), press, ...(mods.length ? [`ku:${mods.join(",")}`] : [])];
}

const MAC_WINDOWS_JXA = `const se = Application("System Events"); const out = [];
se.processes.whose({ visible: true })().forEach((p) => { try { p.windows().forEach((w, i) => { const pos = w.position(), sz = w.size();
out.push({ id: p.name() + "#" + i, app: p.name(), title: w.name() || "", x: pos[0], y: pos[1], w: sz[0], h: sz[1] }); }); } catch (e) {} });
JSON.stringify(out.filter((w) => w.title));`;

// Чего cliclick не умеет — прокрутка, удержание обычных клавиш и правой/средней кнопки, все
// мониторы и проверка разрешений — делает CoreGraphics через JavaScript for Automation
// (osascript -l JavaScript, есть в каждом macOS). До 16.12.2026 этого на Mac не было вовсе.
// Коды клавиш — kVK_* из HIToolbox/Events.h.
export const MAC_KEYCODES = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
  1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23, 9: 25, 7: 26, 8: 28, 0: 29, o: 31, u: 32, i: 34, p: 35, l: 37, j: 38, k: 40, n: 45, m: 46,
  enter: 36, return: 36, tab: 48, space: 49, backspace: 51, esc: 53, escape: 53, delete: 117, del: 117,
  home: 115, end: 119, pageup: 116, pagedown: 121, left: 123, right: 124, down: 125, up: 126,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
  shift: 56, ctrl: 59, control: 59, alt: 58, option: 58, cmd: 55, win: 55, super: 55,
};
// Флаги модификаторов CGEventFlags: прокрутка с shift — вбок, с cmd/ctrl — масштаб.
const MAC_FLAGS = { shift: 0x20000, ctrl: 0x40000, alt: 0x80000, cmd: 0x100000 };
// Кнопки: [нажать, отпустить, номер] — kCGEventRightMouseDown/Up, kCGEventOtherMouseDown/Up.
const MAC_BUTTONS = { right: [3, 4, 1], middle: [25, 26, 2] };

/** Сценарий JXA: список событий из JSON-аргумента — CGEventPost; "info" — мониторы, курсор, разрешения. */
export const MAC_EVENTS_JXA = `ObjC.import("CoreGraphics"); ObjC.import("AppKit"); ObjC.import("ApplicationServices");
// Новых функций может не быть в описаниях моста JXA (CI macOS: нет CGPreflightScreenCaptureAccess):
// тогда — объявить самим; не вышло — разрешение «неизвестно», и это не мешает работе.
const bind = (name, sig) => { if (typeof $[name] !== "function") { try { ObjC.bindFunction(name, sig); } catch (e) {} } return typeof $[name] === "function"; };
bind("CGPreflightScreenCaptureAccess", ["bool", []]);
bind("AXIsProcessTrusted", ["bool", []]);
bind("CGEventCreateScrollWheelEvent2", ["void *", ["void *", "int", "unsigned int", "int", "int", "int"]]);
const ask = (name) => (typeof $[name] === "function" ? Boolean($[name]()) : null);
function run(argv) {
  const ops = JSON.parse(argv[0]);
  const here = () => $.CGEventGetLocation($.CGEventCreate(null));
  if (ops === "info") {
    const list = $.NSScreen.screens; const top = list.objectAtIndex(0).frame.size.height; const screens = [];
    for (let i = 0; i < list.count; i++) { const f = list.objectAtIndex(i).frame;
      screens.push({ x: f.origin.x, y: top - (f.origin.y + f.size.height), w: f.size.width, h: f.size.height, primary: i === 0 }); }
    const at = here();
    return JSON.stringify({ screens, cx: at.x, cy: at.y, ax: ask("AXIsProcessTrusted"), rec: ask("CGPreflightScreenCaptureAccess") });
  }
  for (const o of ops) {
    let e = null;
    if (o.t === "scroll") e = $.CGEventCreateScrollWheelEvent2(null, 1, 2, o.dy, o.dx, 0);
    else if (o.t === "key") e = $.CGEventCreateKeyboardEvent(null, o.code, o.down);
    else if (o.t === "mouse") e = $.CGEventCreateMouseEvent(null, o.type, here(), o.button);
    if (!e) throw new Error("событие не создано: " + o.t);
    if (o.flags) $.CGEventSetFlags(e, o.flags);
    $.CGEventPost(0, e);
    delay(0.01);
  }
  return "ok";
}`;

export const MAC_ACCESS_TEXT = "Mac не дал управлять мышью и клавиатурой: владельцу нужно открыть Системные настройки → Конфиденциальность и безопасность → Универсальный доступ и включить там программу, из которой запущен агент (Liver или Терминал), затем перезапустить агента";
export const MAC_SCREEN_TEXT = "Mac не дал снимать экран: владельцу нужно открыть Системные настройки → Конфиденциальность и безопасность → Запись экрана и включить там программу, из которой запущен агент (Liver или Терминал), затем перезапустить агента";
const signed = (n) => (n < 0 ? String(n) : `+${n}`);

export function macDriver({ exec = run, warn = warnDefault } = {}) {
  const click = (...args) => exec("cliclick", args);
  const events = (ops) => exec("osascript", ["-l", "JavaScript", "-e", MAC_EVENTS_JXA, JSON.stringify(ops)]);
  // Зажатое: имя → модификатор cliclick (mod) или код клавиши CoreGraphics (code).
  const keysHeld = new Map();
  const buttonsHeld = new Set();
  let access = { ax: true, rec: true }; // по последнему «screens»; не узнали — не мешаем
  const heldInfo = () => ({ heldKeys: [...keysHeld.keys()], heldButtons: [...buttonsHeld] });
  const release = async (keys = [...keysHeld.keys()], buttons = [...buttonsHeld]) => {
    keys = keys.filter((k) => keysHeld.has(k)).reverse();
    buttons = buttons.filter((b) => buttonsHeld.has(b));
    if (!keys.length && !buttons.length) return heldInfo();
    const mods = keys.filter((k) => keysHeld.get(k).mod).map((k) => keysHeld.get(k).mod);
    const plain = keys.filter((k) => !keysHeld.get(k).mod).map((k) => ({ t: "key", code: keysHeld.get(k).code, down: false }));
    const other = buttons.filter((b) => b !== "left").map((b) => ({ t: "mouse", type: MAC_BUTTONS[b][1], button: MAC_BUTTONS[b][2] }));
    keys.forEach((k) => keysHeld.delete(k));
    buttons.forEach((b) => buttonsHeld.delete(b));
    if (plain.length || other.length) await events([...plain, ...other]);
    const list = [...(mods.length ? [`ku:${mods.join(",")}`] : []), ...(buttons.includes("left") ? ["du:."] : [])];
    if (list.length) await click(...list);
    return heldInfo();
  };
  const needAccess = () => { if (!access.ax) throw new Error(MAC_ACCESS_TEXT); };
  // -w — пауза после каждого события: шаг пути. Клавиши зажаты на всё действие.
  const glide = (path) => pairs(path).map(([px, py]) => `m:${px},${py}`);
  const act = (op, middle) => {
    needAccess();
    const mods = op.mods?.length ? op.mods.map((m) => MAC_MODS[m]).join(",") : null;
    const list = [...(mods ? [`kd:${mods}`] : []), ...glide(op.path), ...middle, ...(mods ? [`ku:${mods}`] : [])];
    return op.path?.length ? click("-w", String(op.stepMs ?? 8), ...list) : click(...list);
  };
  return {
    async call(op) {
      switch (op.op) {
        case "screens": {
          // Точки (а не пиксели Retina), все мониторы, верх-лево основного — 0,0: так же
          // считают cliclick и screencapture -R.
          const info = JSON.parse((await events("info")).trim());
          access = { ax: info.ax !== false, rec: info.rec !== false };
          return { screens: info.screens, cx: Number(info.cx), cy: Number(info.cy) };
        }
        case "screenshot":
          // Без разрешения «Запись экрана» снимок — только обои: агент слеп, а не видит ошибку.
          if (!access.rec) throw new Error(MAC_SCREEN_TEXT);
          await exec("screencapture", ["-x", ...(op.cursor !== false ? ["-C"] : []), "-R", `${op.x},${op.y},${op.w},${op.h}`, op.path]);
          await exec("sips", ["-z", String(op.oh), String(op.ow), op.path]);
          return { ow: op.ow, oh: op.oh };
        case "windows": {
          // System Events — то же разрешение «Универсальный доступ», что нужно cliclick. Точки, как у cliclick.
          const out = await exec("osascript", ["-l", "JavaScript", "-e", MAC_WINDOWS_JXA]);
          const windows = JSON.parse(out.trim() || "[]").filter((w) => w.w >= 50 && w.h >= 30).slice(0, 40);
          return { windows };
        }
        case "resume": return {};
        case "release": return release();
        case "down": {
          needAccess();
          const keys = [].concat(op.keys ?? []).map((k) => normKey(k)).filter((k) => !keysHeld.has(k));
          const unknown = keys.find((k) => MAC_KEYCODES[k] === undefined);
          if (unknown) throw new Error(`неизвестная клавиша: ${unknown}`);
          const button = op.button && !buttonsHeld.has(op.button) ? op.button : null;
          if (button && button !== "left" && !MAC_BUTTONS[button]) throw new Error(`неизвестная кнопка: ${button}`);
          if (!keys.length && !button) return heldInfo();
          const mods = keys.filter((k) => MAC_MODS[k]);
          const plain = keys.filter((k) => !MAC_MODS[k]);
          // Модификаторы и левая — cliclick (их он держит), остальное — CoreGraphics.
          if (mods.length || button === "left") await click(...(mods.length ? [`kd:${mods.map((k) => MAC_MODS[k]).join(",")}`] : []), ...(button === "left" ? ["dd:."] : []));
          const ev = [...plain.map((k) => ({ t: "key", code: MAC_KEYCODES[k], down: true })), ...(button && button !== "left" ? [{ t: "mouse", type: MAC_BUTTONS[button][0], button: MAC_BUTTONS[button][2] }] : [])];
          if (ev.length) await events(ev);
          mods.forEach((k) => keysHeld.set(k, { mod: MAC_MODS[k] }));
          plain.forEach((k) => keysHeld.set(k, { code: MAC_KEYCODES[k] }));
          if (button) buttonsHeld.add(button);
          return heldInfo();
        }
        case "up": return op.all ? release() : release([].concat(op.keys ?? []).map((k) => normKey(k)), op.button ? [op.button] : []);
        case "moveBy": {
          needAccess();
          // Относительные координаты cliclick (+dx,-dy); с зажатой левой — перетаскивание.
          const verb = buttonsHeld.has("left") ? "dm" : "m";
          const list = pairs(op.steps).map(([dx, dy]) => `${verb}:${signed(dx)},${signed(dy)}`);
          await (op.stepMs > 0 ? click("-w", String(op.stepMs), ...list) : click(...list));
          return {};
        }
        case "move": await act(op, [`m:${op.x},${op.y}`]); return {};
        case "click": await act(op, [`${op.button === "right" ? "rc" : op.count > 1 ? "dc" : "c"}:${op.x},${op.y}`]); return {};
        case "drag": await act(op, [`dd:${op.x},${op.y}`, ...pairs(op.dragPath).map(([px, py]) => `dm:${px},${py}`), `dm:${op.toX},${op.toY}`, `du:${op.toX},${op.toY}`]); return {};
        case "scroll": {
          // Мышь к точке — cliclick, щелчки колеса — CoreGraphics (вниз — отрицательные).
          await act({ ...op, mods: [] }, [`m:${op.x},${op.y}`]);
          const flags = (op.mods ?? []).reduce((sum, m) => sum + (MAC_FLAGS[MAC_MODS[m]] ?? 0), 0);
          const step = op.clicks > 0 ? -1 : 1;
          await events(Array.from({ length: Math.abs(op.clicks) }, () => ({ t: "scroll", dy: step, dx: 0, ...(flags ? { flags } : {}) })));
          return {};
        }
        case "type": needAccess(); await click(`t:${Buffer.from(op.text, "base64").toString("utf8")}`); return {};
        case "keys": needAccess(); await click(...macKeys(op.keys)); return {};
        default: throw new Error(`неизвестная команда: ${op.op}`);
      }
    },
    close() { if (keysHeld.size || buttonsHeld.size) release().catch((error) => warn(`зажатое не отпущено: ${error.message}`)); },
  };
}

// Сколько курсор может «уплыть» без человека: округление координат, сглаживание мыши.
const DRIFT_PX = 4;
// Без действий агента дольше этого — работа считается законченной, как у плашки Windows.
const IDLE_RELEASE_MS = 30_000;

/**
 * Защита владельца на Linux и macOS поверх драйвера: курсор сдвинулся не агентом — значит,
 * мышь взял человек; агент остановлен (HUMAN) до resume — нового сообщения владельца.
 * В начале работы — уведомление (notify), что компьютером управляет агент.
 */
const TYPE_CHUNK = 1000;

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
    // Плашки нет или её окно не поднялось (нет графики для Electron) — уведомление.
    if (!active && (!overlay || overlay.failed?.())) { try { await notify(); } catch { /* уведомление не обязательно */ } }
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
    close() { holding = false; reserveInput = null; schedule(); overlayOff(); overlay?.close(); driver.close(); },
  };
}

/**
 * Плашка, свечение и курсор агента на macOS и Linux: процесс Electron программы Liver
 * (computer-overlay.mjs). Нет Electron (копия из git без desktop/node_modules) — null, и
 * остаётся уведомление. Процесс поднимается при первом show и живёт до close.
 */
export function overlayProcess({ env = process.env, electron = electronBinary(join(here, "..", "desktop")), exists = existsSync, spawnImpl = spawn, texts = uiTexts(env, undefined, { moveHint: true }) } = {}) {
  if (!electron || !exists(electron)) return null;
  let child = null;
  let shown = false;
  let stopHandler = () => {};
  let goneHandler = () => {};
  let nextId = 1;
  let ready = false;
  let failed = false;
  // Удалось ли плашке занять Ctrl+Esc (ответ ready); null — ещё не знаем.
  let shortcut = null;
  const readyWaiters = new Set();
  const settleReady = () => { for (const done of readyWaiters) done(); readyWaiters.clear(); };
  const waiting = new Map();
  const start = () => {
    if (child) return child;
    const { ELECTRON_RUN_AS_NODE: _drop, ...clean } = env;
    // Канал Node, а не stdin: у Electron на Windows stdin закрыт с самого начала.
    child = spawnImpl(electron, [join(here, "computer-overlay.mjs")], { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true, env: { ...clean, LIVER_COMPUTER_UI: JSON.stringify(texts) } });
    const mine = child;
    const gone = () => {
      if (!ready) failed = true;
      const was = child === mine;
      if (was) { child = null; shown = false; ready = false; shortcut = null; }
      for (const done of waiting.values()) done(); waiting.clear();
      settleReady();
      if (was) { try { goneHandler(); } catch { /* слушатель сам разберётся */ } }
    };
    child.on?.("error", gone);
    child.on?.("exit", gone);
    child.on?.("message", (m) => {
      if (!m || typeof m !== "object") return;
      if (m.ready) { ready = true; shortcut = m.shortcut === true; settleReady(); }
      if (m.event === "stop") { shown = false; stopHandler(); }
      if (m.ack !== undefined) { waiting.get(m.ack)?.(); waiting.delete(m.ack); }
    });
    return child;
  };
  const send = (message) => { try { if (child?.connected !== false) child?.send?.(message, () => {}); } catch { /* процесс ушёл */ } };
  return {
    show() { start(); shown = true; send({ cmd: "show" }); },
    hide() { if (!child || !shown) return; shown = false; send({ cmd: "hide" }); },
    point(x, y) { if (child) send({ cmd: "point", x, y }); },
    visible: () => shown && Boolean(child),
    failed: () => failed,
    hideForCapture() {
      if (!child) return Promise.resolve();
      const id = nextId++;
      return new Promise((done) => {
        const timer = setTimeout(() => { waiting.delete(id); done(); }, 1500);
        waiting.set(id, () => { clearTimeout(timer); done(); });
        send({ cmd: "hide", id });
      });
    },
    onStop(handler) { stopHandler = handler; },
    /** Процесс плашки ушёл (упал, закрыт системой). */
    onGone(handler) { goneHandler = handler; },
    /** Подсказка плашки под режим резерва: mouse — только Ctrl+Esc. */
    mode(mouse) { if (child) send({ cmd: "mode", mouse: Boolean(mouse) }); },
    /**
     * Есть ли у владельца Ctrl+Esc: плашка поднята, готова и заняла сочетание. Ждёт ready до
     * timeoutMs. → null — да; иначе причина: "start" (плашка не поднялась), "shortcut" (Ctrl+Esc
     * занят системой или недоступен).
     */
    async stopKey(timeoutMs = 5000) {
      start();
      if (!ready && child) await new Promise((done) => { const timer = setTimeout(done, timeoutMs); readyWaiters.add(() => { clearTimeout(timer); done(); }); });
      if (!ready || !child) return "start";
      return shortcut ? null : "shortcut";
    },
    close() { const c = child; child = null; shown = false; ready = false; shortcut = null; try { c?.disconnect?.(); } catch { /* нет */ } try { c?.kill(); } catch { /* вышел */ } },
  };
}

const NOTICE_TITLE = "Liver";

const NAME_MAX = 40;

/** Какой агент управляет: его имя из реестра (как в панели), без реестра — id; вне агента — "". */
export function agentDisplayName(env = process.env, load = () => loadConfig(configPath(env))) {
  const id = String(env.AGENT_CONSOLE_AGENT_ID ?? "").trim();
  if (!id) return "";
  let name = id;
  try { name = String(load().agents.find((a) => a.id === id)?.purpose ?? "").trim() || id; } catch { /* реестр недоступен — хотя бы id */ }
  return name.length > NAME_MAX ? `${name.slice(0, NAME_MAX - 1)}…` : name;
}

/** Надписи для владельца (плашка, подпись курсора, уведомление) — на языке панели и с именем агента. */
export function uiTexts(env = process.env, name = agentDisplayName(env), { moveHint = false } = {}) {
  let lang = env.AGENT_CONSOLE_LANG;
  if (!lang) { try { lang = readLanguage(env); } catch { lang = null; } }
  const t = translator(lang ?? FALLBACK);
  if (name === undefined) name = agentDisplayName(env);
  // macOS и Linux: ввод человека не блокируется, забрать можно и мышью — так и сказано.
  const hint = t(moveHint ? "computer.ui.banner_hint_move" : "computer.ui.banner_hint");
  // Резерв "mouse": мышью водят скрипты агента — забрать управление только Ctrl+Esc.
  const hintStop = t("computer.ui.banner_hint");
  if (!name) return { agent: t("computer.ui.agent_label"), banner: t("computer.ui.banner"), hint, hintStop, taken: t("computer.ui.taken"), notice: t("computer.ui.notice") };
  return { agent: name, banner: t("computer.ui.banner_named", { name }), hint, hintStop, taken: t("computer.ui.taken_named", { name }), notice: t("computer.ui.notice_named", { name }) };
}

export function platformDriver({ platform = process.platform, env = process.env, command, exec = run, overlay } = {}) {
  if (command) return processDriver(command, { env });
  if (platform === "win32") {
    const ps = windowsProgram("powershell.exe", { platform, env });
    return processDriver([ps, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(here, "computer-win.ps1")], { env: windowsPowerShellEnv({ ...env, LIVER_COMPUTER_UI: JSON.stringify(uiTexts(env)) }), foreground: true });
  }
  const notice = uiTexts(env).notice;
  if (platform === "darwin") {
    return ownerGuard(macDriver({ exec }), { overlay: overlay === undefined ? overlayProcess({ env }) : overlay, notify: () => exec("osascript", ["-e", `display notification ${JSON.stringify(notice)} with title ${JSON.stringify(NOTICE_TITLE)}`]) });
  }
  const session = graphicalEnv(env);
  const inSession = session === env ? exec : (bin, args, opts = {}) => exec(bin, args, { ...opts, env: session });
  return ownerGuard(linuxDriver({ env: session, exec: inSession }), { overlay: overlay === undefined ? overlayProcess({ env: session }) : overlay, notify: () => inSession("notify-send", ["-u", "critical", "-t", "8000", NOTICE_TITLE, notice]) });
}

/**
 * Сколько миллисекунд владелец не трогал мышь и клавиатуру: async () => мс | null (не узнать).
 * Нужно аренде компьютера: после Ctrl+Esc он «владелец», пока 5 минут не простоит
 * (console-core/computer-lease.mjs). Windows — GetLastInputInfo через помощник computer-win.ps1
 * (команда idle, ничего не нажимает); macOS — HIDIdleTime из ioreg (наносекунды); Linux (X11) —
 * xprintidle, нет его — xssstate -i; ни того, ни другого — null.
 */
export function ownerIdleReader({ platform = process.platform, env = process.env, exec = run, driver = null, session = () => graphicalEnv(env) } = {}) {
  // Только число: пустой ответ — «не узнать», а не «владелец только что трогал мышь».
  const number = (text) => { const t = String(text ?? "").trim(); return /^\d+$/.test(t) ? Number(t) : null; };
  if (platform === "win32") {
    return async () => {
      if (!driver) return null;
      try { const r = await driver.call({ op: "idle" }); return Number.isFinite(r?.idleMs) && r.idleMs >= 0 ? r.idleMs : null; } catch { return null; }
    };
  }
  if (platform === "darwin") {
    return async () => {
      try {
        const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(await exec("ioreg", ["-c", "IOHIDSystem"]));
        return m ? Math.round(Number(m[1]) / 1e6) : null;
      } catch { return null; }
    };
  }
  return async () => {
    let opts = {};
    try { const g = session(); if (g !== env) opts = { env: g }; } catch { /* без systemctl — своё окружение */ }
    for (const [bin, args] of [["xprintidle", []], ["xssstate", ["-i"]]]) {
      try { const n = number(await exec(bin, args, opts)); if (n !== null) return n; } catch { /* нет программы — следующая */ }
    }
    return null;
  };
}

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

/** Уменьшение прямоугольника w x h так, чтобы влезть в max: [ow, oh]. */
export function fit(w, h, max) {
  const k = Math.min(1, max.w / w, max.h / h);
  return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))];
}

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
  async function assertInputReaches() {
    const f = await foreground();
    if (f && inputBlocked(f.self, f.fg)) throw new Error(inputBlockedText(leaseTr(), f.fg));
  }
  // Курсор не дошёл до точки (Windows отказала или молча не сдвинула): почему — по окну в фокусе.
  async function notReached(args) {
    const f = await foreground();
    // Курсор не встал, а процесс окна закрыт для нас — вероятно, оно и мешает: сказать об этом.
    if (f && (inputBlocked(f.self, f.fg) || f.fg?.denied === true)) return new Error(inputBlockedText(leaseTr(), f.fg));
    return new Error(leaseText("computer.input.missed", { x: args.x, y: args.y }));
  }

  // checked — проверка уже была (печать кусками).
  async function act(op, args, done, { checked = false } = {}) {
    if (!checked) await assertInputReaches();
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
          return act(await human({ op: "click", ...p, button, count: args.double ? 2 : 1 }, args, p), args, `${args.double ? "Двойной клик" : "Клик"} (${args.x}, ${args.y})${with_}.`);
        }
        case "computer_move": {
          const p = toScreen(args.x, args.y);
          return act(await human({ op: "move", ...p }, args, p), args, `Мышь в (${args.x}, ${args.y})${modsNote(args)}.`);
        }
        case "computer_drag": {
          const from = toScreen(args.x, args.y);
          const to = toScreen(args.to_x, args.to_y);
          const op = await human({ op: "drag", x: from.x, y: from.y, toX: to.x, toY: to.y }, args, from);
          // С зажатой кнопкой рука идёт медленнее и аккуратнее.
          op.dragPath = humanPath(from, to, { rand, slow: 1.4 }).points.flat();
          return act(op, args, `Перетащил (${args.x}, ${args.y}) → (${args.to_x}, ${args.to_y})${modsNote(args)}.`);
        }
        case "computer_scroll": {
          const clicks = Math.max(-50, Math.min(50, Math.trunc(num(args.amount, "amount"))));
          if (!clicks) throw new Error("amount: не ноль");
          const p = toScreen(args.x, args.y);
          return act(await human({ op: "scroll", ...p, clicks }, args, p), args, `Прокрутка ${clicks > 0 ? "вниз" : "вверх"} на ${Math.abs(clicks)}${modsNote(args)}.`);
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
          return act(op, args, `Мышь сдвинута на (${op.dx}, ${op.dy})${ms ? ` за ${ms} мс` : ""}.${heldNote()}`);
        }
        case "computer_hold": {
          const keys = args.keys === undefined || args.keys === null || args.keys === "" ? [] : parseKeys(args.keys);
          const button = parseButton(args.button);
          if (!keys.length && !button) throw new Error("нужно keys (клавиши через +) и/или button (left, right, middle)");
          forbidCtrlEsc(keys, currentHeld().keys);
          const what = heldText(keys, button ? [button] : []);
          const down = { op: "down", ...(keys.length ? { keys } : {}), ...(button ? { button } : {}) };
          if (args.duration_ms === undefined || args.duration_ms === null) {
            return act(down, args, `Зажал ${what}: держится, пока не отпустишь (computer_release) или не вызовешь computer_done; само отпустится через 30 с без действий или когда владелец заберёт управление.${heldNote().replace(" — отпустить: computer_release.", ".")}`);
          }
          const ms = Math.round(num(args.duration_ms, "duration_ms"));
          if (ms < 1 || ms > MAX_HOLD_MS) throw new Error(`duration_ms: от 1 до ${MAX_HOLD_MS}`);
          // Отпустить только то, что зажал этот вызов: зажатое раньше остаётся.
          const before = currentHeld();
          const up = { op: "up", keys: keys.filter((k) => !before.keys.includes(normKey(k))), ...(button && !before.buttons.includes(button) ? { button } : {}) };
          await assertInputReaches();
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
          if (plan.some((step) => step.op && step.op.op !== "up")) await assertInputReaches();
          try {
            for (const step of plan) {
              if (step.wait !== undefined) await wait(step.wait);
              else await call(step.op);
            }
          } catch (error) { await releaseAfterFailure(error); }
          return finish(args, `Серия из ${args.actions.length} шагов выполнена.${heldNote()}`);
        }
        case "computer_done": {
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
    const first = !stopSeen;
    stopSeen = true;
    if (first) stopAt = Date.now();
    stopKeep();
    // Метка и память обёртки — то, что держит остановку после перезапуска: их сбой не молчит.
    try { lease?.markStopped(); } catch (error) { warn(`метка «владелец забрал управление» не записана: ${error.message}`); }
    giveToOwner();
    if (first) { try { await onStopped(); } catch (error) { warn(`остановка не сохранена обёрткой: ${error?.message ?? error}`); } }
  };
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
