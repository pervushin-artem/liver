// Заглушка transcribe_voice.py для тестов: node fake-whisper.mjs <файл> --language <язык>.
// Поведение — по FAKE_WHISPER: ok (по умолчанию), no-module, silence, garbage, hang.
// Каждый запуск дописывает строку в FAKE_WHISPER_LOG, если он задан.
import { appendFileSync, readFileSync } from "node:fs";

const [file, , language] = process.argv.slice(2);
if (process.env.FAKE_WHISPER_LOG) appendFileSync(process.env.FAKE_WHISPER_LOG, `${language}\n`);
const mode = process.env.FAKE_WHISPER ?? "ok";
if (mode === "no-module") {
  process.stderr.write("Traceback (most recent call last):\nModuleNotFoundError: No module named 'faster_whisper'\n");
  process.exit(1);
}
if (mode === "hang") setInterval(() => {}, 1000);
else if (mode === "garbage") process.stdout.write("не JSON");
else {
  const heard = mode === "silence" ? "" : `услышано: ${readFileSync(file, "utf8")} (${language})`;
  process.stdout.write(`${JSON.stringify({ text: heard, language, duration: 1.5 })}\n`);
}
