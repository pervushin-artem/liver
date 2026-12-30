// Слушатель таймеров внутри сессии Claude: хук с `asyncRewake`.
//
// Как это работает. Лаунчер прописывает сессии агента хуки SessionStart и Stop с
// этой командой и `asyncRewake: true`. Claude Code запускает такой хук В ФОНЕ, ход не
// ждёт его, а когда хук выходит с кодом 2, его вывод приходит модели и БУДИТ её — в
// том числе простаивающую. Значит, слушатель просто ждёт события в своей очереди
// (%AGENT_CONSOLE_HOME%\timers\inbox\<id>\) и, дождавшись, печатает задание и выходит
// с кодом 2. Проверено исполнением на claude 2.1.316 (docs/ТАЙМЕРЫ.md).
//
// Один слушатель на сессию. Хук Stop срабатывает после КАЖДОГО хода, поэтому новые
// экземпляры приходят постоянно; лишний видит живого предшественника той же сессии и
// сразу выходит с кодом 0 (молча). После доставки слушатель выходит сам, и следующий
// Stop (конец разбуженного хода) ставит нового.
//
// Чего слушатель не делает: не принимает событие без подписи ключом агента и не
// живёт дольше своей сессии (CLAUDE_PID — номер процесса claude, его ставит сам
// Claude Code в окружение хука; проверено исполнением).

import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

// Пока слушатель ждёт (всю жизнь сессии), в памяти — только лёгкая основа таймеров
// (timers-base.mjs) и пути. Проверка подписи, забор событий и текст задания — в timers.mjs со
// словарями и расписанием: он загружается, только когда в ящике появилось событие
// (tests/test-timers.mjs держит граф импортов). Флаги Node, с которыми хук запускает слушателя, —
// timer-listener-flags.mjs.
import { writeFileAtomic } from "./fsutil.mjs";
import { idIssue } from "./id-rules.mjs";
import { agentStateDir } from "./paths.mjs";
import { pidAlive } from "./platform/processes.mjs";
import { LISTENER_BEAT_MS, inboxDir, listenerFile, readListener, timersDir, touchBeat, withStoreLock } from "./timers-base.mjs";

const POLL_MS = Number(process.env.AGENT_CONSOLE_TIMER_POLL_MS || 1000);
// Хуку задан потолок в ~22 суток (лаунчер, `timeout`). Слушатель продлевает себя
// раньше: выходит с коротким служебным сообщением, ход закрывается, Stop ставит нового.
// Цена — один пустой ход раз в 20 суток полного молчания агента.
const REFRESH_MS = Number(process.env.AGENT_CONSOLE_TIMER_REFRESH_MS || 20 * 24 * 3600_000);

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : "";
}

const agentId = arg("agent");
const env = { ...process.env };
if (arg("home")) env.AGENT_CONSOLE_HOME = arg("home");
const claudePid = Number(env.CLAUDE_PID);

function log(message) {
  try {
    const file = join(timersDir(env), "listeners", `${agentId}.log`);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${new Date().toISOString()} pid=${process.pid} ${message}\n`);
  } catch { /* журнал не важнее доставки */ }
}

function finish(code, text = "") {
  if (!text) process.exit(code);
  process.stdout.write(text, () => process.exit(code));
}

function readStdin(timeoutMs = 2000) {
  return new Promise((resolve) => {
    let data = "";
    const done = () => resolve(data);
    const timer = setTimeout(done, timeoutMs);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { data += chunk; });
    process.stdin.on("end", () => { clearTimeout(timer); done(); });
    process.stdin.on("error", () => { clearTimeout(timer); done(); });
  });
}

/** Чат оператора для подсказки агенту: если допущен ровно один человек. */
function operatorChat() {
  try {
    const access = JSON.parse(readFileSync(join(agentStateDir(agentId, env), "access.json"), "utf8"));
    return Array.isArray(access.allowFrom) && access.allowFrom.length === 1 ? String(access.allowFrom[0]) : "";
  } catch { return ""; }
}

function ownsSlot() {
  const current = readListener(agentId, env);
  return current && current.pid === process.pid;
}

function releaseSlot() {
  try { withStoreLock(env, () => { if (ownsSlot()) rmSync(listenerFile(agentId, env), { force: true }); }); } catch { /* ignore */ }
}

async function main() {
  if (idIssue(agentId)) return finish(0);
  const input = await readStdin();
  let hook = {};
  try { hook = JSON.parse(input || "{}"); } catch { hook = {}; }
  if (!pidAlive(claudePid)) { log("нет CLAUDE_PID живой сессии — выхожу"); return finish(0); }

  const claimed = withStoreLock(env, () => {
    const current = readListener(agentId, env);
    if (current?.alive && current.pid !== process.pid && current.claudePid === claudePid) return false;
    writeFileAtomic(listenerFile(agentId, env), JSON.stringify({
      pid: process.pid, claudePid, sessionId: String(hook.session_id ?? ""), hook: String(hook.hook_event_name ?? ""),
      startedAt: new Date().toISOString(), beat: true,
    }));
    return true;
  });
  if (!claimed) return finish(0);
  log(`слушаю (сессия ${claudePid}, ${hook.hook_event_name ?? "?"})`);

  const startedAt = Date.now();
  // Пульс: панель считает слушателя живым, только пока он отмечается (номер процесса после
  // перезагрузки достаётся другому).
  let beatAt = Date.now();

  // Шаг ожидания: true — слушатель уходит (process.exit уже вызван), false — ждать дальше.
  const step = async () => {
    // Код доставки — до проверок сессии и места: загрузка идёт долго, и после неё сессия могла
    // закрыться — забранное для мёртвой сессии событие пропало бы.
    const pending = inboxHasEvents();
    if (pending && !(await loadTimers())) { releaseSlot(); finish(0); return true; }
    if (!pidAlive(claudePid)) { releaseSlot(); log("сессия закрыта — выхожу"); finish(0); return true; }
    if (!ownsSlot()) { log("место занял другой слушатель — выхожу"); finish(0); return true; }
    if (Date.now() - beatAt >= LISTENER_BEAT_MS / 2) { beatAt = Date.now(); touchBeat(listenerFile(agentId, env)); }
    const prompt = pending ? takeDeliverable() : "";
    if (prompt) { releaseSlot(); finish(2, prompt); return true; }
    if (Date.now() - startedAt > REFRESH_MS) {
      releaseSlot();
      log("продлеваю слушатель");
      finish(2, "[Панель агентов] Служебное продление слушателя таймеров. Ничего делать не нужно и отвечать оператору не нужно — просто закончи ход.");
      return true;
    }
    return false;
  };
  // Повторяющийся сбой (ключ не читается, хранилище занято) — в журнал один раз, а не каждую секунду.
  let lastFailure = "";
  const loop = async () => {
    let done = false;
    try { done = await step(); lastFailure = ""; } catch (error) {
      if (error.message !== lastFailure) log(`сбой цикла: ${error.message}`);
      lastFailure = error.message;
    }
    if (!done) setTimeout(loop, POLL_MS);
  };
  loop();
}

/** Есть ли в ящике файл события — дёшево, без чтения и без модулей таймеров. */
function inboxHasEvents() {
  try { return readdirSync(inboxDir(agentId, env)).some((name) => name.endsWith(".json")); } catch { return false; }
}

let timers = null;   // console-core/timers.mjs — при первом событии в ящике

/**
 * Загрузить код доставки (timers.mjs со словарями и расписанием). false — не загрузился:
 * панель обновилась под живой сессией (обновление агентов не перезапускает), и новый код не
 * сходится с уже загруженной основой. Тогда слушатель уходит молча и освобождает место: событие
 * ждёт в ящике, его наберёт в консоль супервизор, как сессии без слушателя, а следующий Stop
 * поставит слушателя новой версии. Будить модель здесь нельзя: при сломанной установке каждый
 * новый слушатель будил бы её снова. Загрузка, которая прошла, берёт из памяти уже загруженную
 * основу (timers-base.mjs, пути, замок) прежней версии — как и раньше, когда слушатель грузил всё
 * при старте: формат ящика и места слушателя между версиями не меняется молча.
 */
async function loadTimers() {
  if (timers) return true;
  try { timers = await import("./timers.mjs"); return true; }
  catch (error) { log(`код таймеров не загрузился (${error.message}) — выхожу`); return false; }
}

/**
 * Подписанные свободные события ящика → текст задания (забраны под замком), иначе "".
 * Неподписанное или чужое не исполняется и откладывается в сторону для разбора.
 */
function takeDeliverable() {
  const key = timers.agentKey(agentId, env);
  const valid = [];
  for (const event of timers.readInbox(agentId, env)) {
    if (event.agent === agentId && timers.verifyEvent(event, key)) { valid.push(event); continue; }
    const rejected = join(timersDir(env), "rejected");
    mkdirSync(rejected, { recursive: true });
    try { renameSync(event.path, join(rejected, `${agentId}-${Date.now()}.json`)); } catch { rmSync(event.path, { force: true }); }
    log(`отклонено событие без верной подписи`);
  }
  // Событие, которое супервизор сейчас набирает в консоль (или уже набрал), — его; берём
  // только свободные, и под замком хранилища (takeEvents): одно событие — один доставщик.
  const free = valid.filter((e) => timers.consoleState(e) === null);
  const taken = free.length ? timers.takeEvents(agentId, free, { env, via: "hook" }) : [];
  if (!taken.length) return "";
  log(`доставляю: ${taken.map((e) => e.id).join(", ")}`);
  return timers.formatPrompt(taken, { operatorChat: operatorChat() });
}

main().catch((error) => { log(`сбой: ${error.message}`); finish(0); });
