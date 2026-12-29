// Пауза агентов для супервизора Windows (panel/agent-pause.ps1): решения и файл паузы — в ядре,
// у PowerShell — только процессы. Вход и выход — файлами JSON (UTF-8): Windows PowerShell 5.1
// пропускает аргументы и вывод внешней программы через ANSI, и кириллица превратилась бы в мусор.
//   node console-core/pause-cli.mjs <on|off|auto|step|failed|status> [--input <файл>] --json-out <файл>
// on — { value, rows, modelServer }; auto — { programRunning }; step — { up: [ключи] }; failed — { key }.

import { parsePauseValue, pauseView, readPause } from "./agent-pause.mjs";
import { readJsonRequired, writeFileAtomic } from "./fsutil.mjs";
import { messageOf, panelTranslator } from "./i18n.mjs";
import { isMain } from "./platform/is-main.mjs";
import { pauseAutoEnd, pauseOff, pauseOn, pauseStartFailed, pauseStep } from "./pause-resume.mjs";

export function runPauseCommand(command, input, { env = process.env, now = new Date(), log = (line) => process.stderr.write(`${line}\n`) } = {}) {
  const onCorrupt = ({ aside }) => log(`файл паузы испорчен, отложен: ${aside}`);
  switch (command) {
    case "on": {
      const choice = parsePauseValue(input.value, now);
      if (!choice.on) throw new Error("pause on: value off");
      return { view: pauseView(pauseOn(env, input.rows ?? [], choice, { now, modelServer: Boolean(input.modelServer), onCorrupt }), now) };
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
      const up = new Set((input.up ?? []).map(String));
      const { start, done } = pauseStep(env, { now, up: (key) => up.has(key), log, onCorrupt });
      return { start: start.map(({ key, kind, id }) => ({ key, kind, id })), done };
    }
    case "failed":
      pauseStartFailed(env, String(input.key ?? ""), { onCorrupt });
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
    emit(runPauseCommand(command, arg("--input") ? readJsonRequired(arg("--input")) : {}));
  } catch (error) {
    emit({ error: messageOf(error, panelTranslator(process.env)) });
    process.exitCode = 1;
  }
}
