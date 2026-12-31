// Пауза агентов для супервизора Windows (panel/agent-pause.ps1): решения и файл паузы — в ядре,
// у PowerShell — только процессы. Вход и выход — файлами JSON (UTF-8): Windows PowerShell 5.1
// пропускает аргументы и вывод внешней программы через ANSI, и кириллица превратилась бы в мусор.
//   node console-core/pause-cli.mjs <on|stopped|off|auto|step|failed|announce|status> [--input <файл>] --json-out <файл>
// on — { value, rows, modelServer }; stopped — { up: [ключи работающих] }; auto — { programRunning };
// step — { up: [{ key, state }] }; failed — { key }.
// После шага, которому есть что сказать людям, сообщения шлёт отдельный процесс
//   node console-core/pause-cli.mjs notify
// (pause-notice.mjs): его запускает эта же команда (announce — только проверить и запустить) или
// служба Linux и macOS; супервизор его не ждёт.

import { parsePauseValue, pauseView, readPause } from "./agent-pause.mjs";
import { readJsonRequired, writeFileAtomic } from "./fsutil.mjs";
import { messageOf, panelTranslator } from "./i18n.mjs";
import { isMain } from "./platform/is-main.mjs";
import { announcePause, runPauseNotices } from "./pause-notice.mjs";
import { pauseAutoEnd, pauseOff, pauseOn, pauseStartFailed, pauseStep, pauseStopped } from "./pause-resume.mjs";

export function runPauseCommand(command, input, { env = process.env, now = new Date(), log = (line) => process.stderr.write(`${line}\n`) } = {}) {
  const onCorrupt = ({ aside }) => log(`файл паузы испорчен, отложен: ${aside}`);
  switch (command) {
    case "on": {
      const choice = parsePauseValue(input.value, now);
      if (!choice.on) throw new Error("pause on: value off");
      return { view: pauseView(pauseOn(env, input.rows ?? [], choice, { now, modelServer: Boolean(input.modelServer), onCorrupt }), now) };
    }
    case "stopped": {
      const up = new Set((input.up ?? []).map(String));
      pauseStopped(env, (key) => up.has(key), { onCorrupt });
      return { ok: true };
    }
    case "off": {
      const state = pauseOff(env, { now, by: "owner", onCorrupt });
      return { ended: Boolean(state), view: pauseView(state ?? readPause(env), now) };
    }
    case "auto": {
      const running = input.programRunning;
      return { end: pauseAutoEnd(env, { now, programRunning: typeof running === "boolean" ? running : null, onCorrupt }) };
    }
    case "step": {
      // Супервизор прежней версии (обновление на ходу) присылает одни ключи — без состояния.
      const states = new Map((input.up ?? []).map((row) => (typeof row === "string" ? [row, "idle"] : [String(row?.key), String(row?.state || "idle")])));
      const { start, done } = pauseStep(env, { now, stateOf: (key) => states.get(key) ?? null, log, onCorrupt });
      return { start: start.map(({ key, kind, id }) => ({ key, kind, id })), done };
    }
    case "failed":
      pauseStartFailed(env, String(input.key ?? ""), { now, onCorrupt });
      return { ok: true };
    case "announce":
      return { ok: true };
    case "status":
      return { view: pauseView(readPause(env, { onCorrupt }), now) };
    default:
      throw new Error(`pause: unknown command ${command}`);
  }
}

if (isMain(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  const arg = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : null; };
  const out = arg("--json-out");
  const emit = (value) => { const text = `${JSON.stringify(value)}\n`; if (out) writeFileAtomic(out, text); else process.stdout.write(text); };
  try {
    if (command === "notify") await runPauseNotices(process.env);
    else {
      emit(runPauseCommand(command, arg("--input") ? readJsonRequired(arg("--input")) : {}));
      if (command !== "status") announcePause(process.env);
    }
  } catch (error) {
    emit({ error: messageOf(error, panelTranslator(process.env)) });
    process.exitCode = 1;
  }
}
