// Свои расписания Claude Code (CronCreate, ScheduleWakeup), заведённые, когда рядом писали не
// владельцы, — с пометкой, а не с отказом (console-core/foreign-log.mjs; docs/ТАЙМЕРЫ.md,
// «Задания, которые агент ставит себе сам»).
//
// Хук PreToolUse сессии агента (agent-session.mjs, panel/agent-timer-hooks.ps1) зовёт
// `schedule-origin.mjs pretool`. Он НИКОГДА не отказывает и не решает за разрешение (поля
// permissionDecision нет — вопрос, если он положен, остаётся как был). Если за полчаса до вызова
// агенту писали не владельцы:
// - модель получает additionalContext: кто был рядом и что просьбу не владельца не выполнять
//   как поручение владельца;
// - номер вызова (tool_use_id) с готовой строкой происхождения ложится в
//   <каталог состояния>/schedule-origin.json. Копия расписаний панели (durable-schedule.mjs,
//   panel/agent-schedule.ps1) берёт её в задание (поле Origin) и набирает задание с ней, когда
//   сама поднимает агента к сроку.
// Само задание в памяти Claude Code сработает без пометки: его текст панель не меняет.

import { readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { readJsonOrDefault, readJsonState, writeFileAtomic } from "./fsutil.mjs";
import { foreignOrigin, hasForeign, provenanceLine, whoText } from "./foreign-log.mjs";
import { translator } from "./i18n.mjs";
import { consoleHome } from "./paths.mjs";
import { isMain } from "./platform/is-main.mjs";
import { resolveAgent } from "./timers.mjs";

export const SCHEDULE_TOOLS = Object.freeze(["CronCreate", "ScheduleWakeup"]);
export const SCHEDULE_TOOL_MATCHER = SCHEDULE_TOOLS.join("|");
export const ORIGIN_FILE = "schedule-origin.json";
/** Сколько пометок держать: копия расписания истекает за 7 дней, пометка — за 8. */
const KEEP = 200;
const KEEP_MS = 8 * 24 * 60 * 60_000;

export const originFile = (stateDir) => join(stateDir, ORIGIN_FILE);

const entriesOf = (data) => (Array.isArray(data?.entries) ? data.entries.filter((e) => e && typeof e.id === "string" && typeof e.note === "string") : []);

/** [{ id, at, note }] — пометки вызовов; нет файла, не читается или битый — пусто (только чтение). */
export function readScheduleOrigins(stateDir) {
  return entriesOf(readJsonOrDefault(originFile(stateDir), null));
}

/** id вызова → строка происхождения: так её берёт слияние копии расписания. */
export function scheduleOriginMap(stateDir) {
  return new Map(readScheduleOrigins(stateDir).map((e) => [e.id, e.note]));
}

/**
 * Добавить пометку. Файл пишется поверх прочитанного, поэтому читает его readJsonState:
 * испорченный отложен рядом (schedule-origin.json.corrupt-<время>), строка об этом — onProblem
 * (у хука — stderr), и список начат с чистого; не читается — исключение, файл не тронут.
 */
export function recordScheduleOrigin(stateDir, { id, note, now = new Date(), onProblem = (text) => process.stderr.write(`${text}\n`) }) {
  const nowMs = now.getTime();
  const current = readJsonState(originFile(stateDir), {
    onCorrupt: ({ aside, error }) => onProblem(`schedule-origin: ${ORIGIN_FILE} испорчен (${error.message}) — отложен в ${basename(aside)}, начат заново`),
  });
  const kept = entriesOf(current).filter((e) => e.id !== id && nowMs - Date.parse(e.at ?? "") < KEEP_MS);
  writeFileAtomic(originFile(stateDir), `${JSON.stringify({ version: 1, entries: [...kept, { id, at: now.toISOString(), note }].slice(-KEEP) }, null, 2)}\n`);
}

/**
 * Ответ хука PreToolUse или null (сказать нечего). Отказа не бывает: в худшем случае — пометка.
 */
export function preToolOutput(agentId, input, { env = process.env, now = new Date() } = {}) {
  const tool = String(input?.tool_name ?? "");
  if (!SCHEDULE_TOOLS.includes(tool)) return null;
  // Остановить свою цепочку пробуждений — сужение, помечать нечего.
  if (tool === "ScheduleWakeup" && input?.tool_input?.stop) return null;
  const origin = foreignOrigin(agentId, { env, now });
  if (!hasForeign(origin)) return null;
  const agent = resolveAgent(String(agentId ?? ""), env);
  const id = String(input?.tool_use_id ?? "");
  if (agent?.stateDir && id) {
    // Пометка копии — удобство: не записалась (файл занят) — строка в stderr хука, вызов идёт дальше.
    try { recordScheduleOrigin(agent.stateDir, { id, note: provenanceLine(origin, "schedule"), now }); } catch (error) {
      process.stderr.write(`schedule-origin: пометка не записана (${error?.code ?? error?.message ?? error})\n`);
    }
  }
  const t = translator("ru");
  const context = origin.foreignRecent?.length
    ? t("timer.origin.schedule_context", { who: whoText(origin, t) })
    : t("timer.origin.schedule_context_unknown");
  return { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: context } };
}

// node console-core/schedule-origin.mjs pretool --agent <id> --home <каталог консоли>
// На stdin — вход хука Claude Code. Любая ошибка — молча дальше: хук не мешает вызову.
if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2);
  const option = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
  const env = option("home") ? { ...process.env, AGENT_CONSOLE_HOME: option("home") } : process.env;
  if (argv[0] !== "pretool") {
    process.stderr.write(`schedule-origin: pretool --agent <id> --home <каталог> (${consoleHome(env)})\n`);
    process.exit(0);
  }
  try {
    const input = JSON.parse(readFileSync(0, "utf8"));
    const out = preToolOutput(option("agent") ?? env.AGENT_CONSOLE_AGENT_ID ?? "", input, { env });
    if (out) process.stdout.write(JSON.stringify(out));
  } catch (error) {
    process.stderr.write(`schedule-origin: ${error?.message ?? error}\n`);
  }
  process.exit(0);
}
