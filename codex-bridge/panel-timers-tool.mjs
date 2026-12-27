// Таймеры панели для агента Codex. Агент Claude заводит их командой timers.mjs, а песочница
// Codex в каталог панели не пускает — поэтому команду исполняет мост, вне песочницы и от
// имени своего агента (AGENT_CONSOLE_AGENT_ID). Границы те же: их держит сама команда —
// только свои таймеры, набор ключей без путей, предел числа и частоты.
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

import { consoleHome } from "../console-core/paths.mjs";
import { nodeChildEnv } from "../console-core/platform/programs.mjs";
import { childEnv } from "./child-env.mjs";

const COMMAND = fileURLToPath(new URL("../console-core/timers.mjs", import.meta.url));
const ACTIONS = ["list", "add", "edit", "pause", "resume", "delete", "fire", "history"];
const NEEDS_ID = new Set(["edit", "pause", "resume", "delete", "fire"]);
const FIELDS = { title: "title", prompt: "prompt", every: "every", first: "first", cron: "cron", timeZone: "tz", until: "until", whenOffline: "offline" };

export const PANEL_TIMERS_TOOL = Object.freeze({
  type: "function",
  name: "PanelTimers",
  description: "Твои расписания в панели: переживают перезапуск, видны владельцу, срабатывание приходит тебе сообщением «[Таймер панели агентов] …». add — every или cron, title и prompt; нужное на время (на пару дней) — с until, постоянное — без. Остальное по id из list. Не чаще раза в 5 минут, не больше 20. Заведя таймер, назови владельцу id и расписание.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ACTIONS },
      id: { type: "string", maxLength: 64, description: "id таймера — для edit, pause, resume, delete, fire." },
      title: { type: "string", maxLength: 200 },
      prompt: { type: "string", maxLength: 8000, description: "Задание, которое ты получишь при срабатывании." },
      every: { type: "string", maxLength: 20, description: "Интервал: 30m, 1h, 2h30m, 1d." },
      first: { type: "string", maxLength: 40, description: "Первое срабатывание для every: ЧЧ:ММ или дата ISO." },
      cron: { type: "string", maxLength: 100, description: "Пять полей cron, например 0 9 * * 1-5." },
      timeZone: { type: "string", maxLength: 60, description: "Зона для cron, например Europe/Moscow." },
      until: { type: "string", maxLength: 40, description: "До какой даты ISO; нет — бессрочно." },
      whenOffline: { type: "string", enum: ["skip", "start"], description: "start — поднять тебя, если ты выключен; иначе пропуск." },
    },
    required: ["action"],
    additionalProperties: false,
  },
});

/** Ключи команды из полей инструмента; отказ — исключением. */
export function timerArgs(args = {}) {
  const { action, id } = args;
  if (!ACTIONS.includes(action)) throw new Error(`action: ${ACTIONS.join(", ")}`);
  const out = [action];
  if (NEEDS_ID.has(action)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(String(id ?? ""))) throw new Error("нужен id таймера — он в list");
    out.push(String(id));
  }
  if (action === "add" || action === "edit") {
    for (const [field, flag] of Object.entries(FIELDS)) {
      if (args[field] === undefined) continue;
      const value = String(args[field]);
      // Команда приняла бы такое значение за следующий ключ.
      if (value.startsWith("--")) throw new Error(`${field}: не начинай с «--»`);
      out.push(`--${flag}`, value);
    }
  }
  return out;
}

/** → { success, text }; исключений нет. */
export function executePanelTimers(args, { env = process.env, agentId = env.AGENT_CONSOLE_AGENT_ID } = {}) {
  return new Promise((done) => {
    let command;
    try {
      if (!agentId?.trim()) throw new Error("таймеры есть только у агента панели");
      command = timerArgs(args);
    } catch (error) { done({ success: false, text: error.message }); return; }
    execFile(process.execPath, [COMMAND, "--home", consoleHome(env), ...command], {
      env: childEnv(nodeChildEnv(env), { AGENT_CONSOLE_AGENT_ID: agentId }), windowsHide: true, timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout, stderr) => done({ success: !error, text: (error ? stderr.trim() || error.message : stdout.trim()) || "готово" }));
  });
}
