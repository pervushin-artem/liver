// Управление компьютером: описания инструментов для модели, что сказать агенту, пределы и тексты
// (computer.mjs — сессия управления; карта модулей — docs/ЧАТЫ.md, «Код управления компьютером»).
import { LEASE_IDLE_MS } from "../console-core/computer-lease.mjs";
import { blocksOwnerInput, gamesMayMissRelativeMouse } from "../console-core/platform/computer.mjs";

export const FULL_MAX = { w: 1568, h: 980 };
export const ZOOM_MAX = { w: 1568, h: 1568 };
export const MAX_TEXT = 5000;
// Владелец забрал управление: кнопкой на плашке или сам взял мышь (или её двигала другая
// программа). Роутер закрывает компьютер до его нового сообщения в личке.
export const STOPPED_TEXT = "владелец забрал управление компьютером. Не пытайся снова: экран, мышь и клавиатура закрыты до его нового сообщения в этом чате. Напиши ему, на чём остановился и что осталось.";

/** Что сказать агенту о компьютере: как владелец видит работу и как забирает управление. */
export function computerInstructions(platform = process.platform) {
  const how = blocksOwnerInput(platform)
    ? "Пока ты работаешь, у владельца мышь и клавиатура не действуют, на экране синяя плашка и синий курсор; закончил — сразу computer_done. Владелец может забрать управление Ctrl+Esc"
    : "Пока ты работаешь, владелец видит синюю рамку и плашку (или уведомление); закончил — сразу computer_done. Владелец забирает управление Ctrl+Esc или просто двинув мышь";
  const mac = gamesMayMissRelativeMouse(platform) ? " На Mac игры могут не видеть computer_move_by." : "";
  return `Компьютер владельца: экран, мышь, клавиатура — только по его просьбе. Начни с computer_screenshot, координаты — по последнему снимку. Смотри туда, где работаешь: мониторов несколько — сначала screen: "all" (все разом, мельче), потом нужный монитор или одно окно (computer_windows → window), мелкое — через region. Клавиши — любые и любые сочетания (ctrl+c, ctrl+v, ctrl+z, alt+tab, win+left…)", кроме Ctrl+Esc". Зажать Shift, Ctrl, Alt или Win на время клика, перетаскивания или прокрутки — параметр modifiers (например, перетащить окно с зажатым shift, ctrl+клик для выбора нескольких). Игры и всё, где важно время: computer_hold — нажать и держать клавишу или кнопку мыши (держится, пока смотришь снимки и делаешь другое; отпустить — computer_release), computer_move_by — сдвиг мыши на dx, dy (поворот камеры в игре: игры не видят, куда поставлен курсор), computer_sequence — несколько действий одним вызовом без снимков между ними.${mac} Всё зажатое отпускается само по computer_done, через 30 секунд без действий и когда владелец забирает управление. Компьютер один на всех агентов панели: первое действие занимает его за тобой (в первом computer_screenshot укажи task — коротко, что делаешь: это видят другие агенты), computer_done освобождает, ${Math.round(LEASE_IDLE_MS / 60_000)} минуты без действий — освобождается сам. Занят другим агентом — отказ скажет кто, с какого времени и как спросить его самого; не перехватывай: спроси его или встань в очередь computer_wait — панель напишет, когда освободится. Владелец забрал управление у любого агента — компьютер у владельца, пока он 5 минут не трогает мышь и клавиатуру: не начинай, встань в очередь computer_wait (сразу можно, только если после этого владелец написал именно тебе). Кто за компьютером сейчас — computer_status. Долгая работа, где ввод шлют твои скрипты (час и больше): computer_reserve с minutes, task и input ("mouse", если скрипты водят мышью, иначе "keys") → скрипты перед каждым вводом проверяют команду из ответа (код 0 — можно, 3 — пауза) → computer_done в конце; не держи компьютер действиями «для поддержки». ${how} — тогда компьютер закрыт до его нового сообщения: не пытайся снова, напиши, на чём остановился.`;
}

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
export const BUTTONS = ["left", "right", "middle"];

// Как владелец забирает управление во время резерва — по системе: на Windows помощник
// перехватывает его настоящий ввод и ловит Ctrl+Esc; на macOS и Linux при input "keys" —
// движение мыши (сверка) или Ctrl+Esc плашки, при "mouse" — только Ctrl+Esc плашки (без плашки
// "mouse" не принимается).
export function reserveStopText(platform = process.platform) {
  return blocksOwnerInput(platform)
    ? "Ctrl+Esc: настоящие мышь и клавиатура владельца на это время перехвачены, ввод твоих скриптов проходит"
    : "при input \"keys\" — движение мыши владельцем или Ctrl+Esc на плашке, при \"mouse\" — только Ctrl+Esc на плашке; без плашки \"mouse\" не принимается";
}
const RESERVE_STOP_TEXT = reserveStopText();

const POINT = { x: { type: "number" }, y: { type: "number" } };
const MODS = { modifiers: { type: "string", description: "клавиши, зажатые на время действия, через +: shift, ctrl, alt, win (на Mac cmd). Например shift — перетащить окно с привязкой, ctrl — выбрать несколько." } };
const AFTER = { screenshot: { type: "boolean", description: "снимок после действия (по умолчанию да)" } };
export const COMPUTER_TOOL_DEFS = [
  { name: "computer_screenshot", description: "Снимок экрана компьютера, на котором ты запущен. Смотри туда, где работаешь, а не на всё подряд: чем меньше область, тем крупнее детали и точнее клики. Порядок: 1) мониторов несколько или не знаешь, где нужное, — screen: \"all\", все мониторы одной картинкой, оглядеться; 2) работаешь в одной программе — window: номер из computer_windows (только это окно) или screen: номер монитора; 3) мелкий текст или плотный интерфейс — region {x, y, width, height}: увеличенный фрагмент последнего снимка, любой, хоть на стыке мониторов. Координаты для остальных computer_* — в пикселях последнего снимка монитора, окна или всех мониторов (не фрагмента). По умолчанию — тот же монитор, что в прошлый раз, сначала основной.",
    inputSchema: { type: "object", properties: { screen: { type: ["number", "string"], description: "номер монитора или \"all\"" }, cursor: { type: "boolean", description: "курсор мыши на снимке (по умолчанию да); false — без курсора, если владелец просит снимок без мышки" }, task: { type: "string", description: "коротко, что ты делаешь за компьютером (до 120 знаков): видно другим агентам, пока компьютер у тебя. Укажи в первом снимке, поменялась задача — в следующем" }, window: { type: "number", description: "номер окна из последнего computer_windows; это окно запоминается (до следующего твоего ввода в другое окно) — на Windows, если в фокусе окно администратора, клавиши и печать сначала выведут вперёд его" }, region: { type: "object", properties: { ...POINT, width: { type: "number" }, height: { type: "number" } }, required: ["x", "y", "width", "height"] } } } },
  { name: "computer_windows", description: "Список открытых окон: номер, программа, заголовок, на каком мониторе. Чтобы посмотреть одно окно — computer_screenshot с window: номер. Окно перекрыто другими — на снимке то, что сверху: кликни по его заголовку, чтобы вывести вперёд. Windows: в фокусе окно администратора («Диспетчер задач»), а ему ввод агента не доходит — клик (и наведение, прокрутка, перетаскивание) выводит вперёд окно под точкой, кнопка и сдвиг мыши без точки — окно под курсором, а клавиши и печать — окно, названное computer_screenshot с window (или последнее, куда шёл твой ввод); само окно администратора агенту недоступно.",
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

// Печать кусками: между ними защита владельца (Linux и macOS) сверяет мышь.
export const TYPE_CHUNK = 1000;
// Без действий агента дольше этого — работа считается законченной, как у плашки Windows.
export const IDLE_RELEASE_MS = 30_000;
// Помощник (computer-win.ps1, плашка Electron) без обращений столько — закрывается и поднимается
// снова при следующем (computer-helper.mjs). Дольше простоя аренды (3 мин): компьютер уже ничей.
export const HELPER_REST_MS = 5 * 60_000;
