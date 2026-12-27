// Расшифровка голосового одной командой — для Telegram-плагина общего режима (вставка voice v4
// в console-core/plugin-reply-patch.mjs): тот же модуль, что у роутера чатов и моста Codex,
// поэтому способ расшифровки (и его смена на whisper.cpp) у всех один.
//   node codex-bridge/transcribe-voice.mjs <файл> [--language ru]
// Печатает {"text": "..."}; не вышло — {"text": "", "error": "<причина>"} и код 0: причину
// плагин передаёт агенту, а не строку «Command failed».

import { pathToFileURL } from "node:url";

import { defaultPython, transcribeVoice } from "./voice-transcriber.mjs";

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
export async function main(argv = process.argv.slice(2), env = process.env, write = (s) => process.stdout.write(s)) {
  const at = argv.indexOf("--language");
  const language = at >= 0 ? argv[at + 1] : "ru";
  const file = argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--language");
  if (!file) { write(`${JSON.stringify({ text: "", error: "no file" })}\n`); return 2; }
  try {
    const text = await transcribeVoice(file, { python: env.AGENT_CONSOLE_PYTHON || defaultPython(), language, env });
    write(`${JSON.stringify({ text })}\n`);
  } catch (error) {
    write(`${JSON.stringify({ text: "", error: String(error?.message ?? error).split("\n")[0].slice(0, 200) })}\n`);
  }
  return 0;
}

// По настоящему пути: папка с мостом может быть ссылкой (macOS /var → /private/var).
const realOf = (path) => { let out = path; try { out = realpathSync.native(path); } catch { /* нет файла */ } return process.platform === "win32" ? out.toLowerCase() : out; };
if (process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) process.exitCode = await main();
