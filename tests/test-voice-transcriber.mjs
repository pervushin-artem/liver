// Расшифровка голосовых (codex-bridge/voice-transcriber.mjs): одна для моста Codex и роутера
// чатов Claude. Вместо Python — заглушка tests/fixtures/fake-whisper.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { SCRIPT, defaultPython, transcribeVoice } from "../codex-bridge/voice-transcriber.mjs";

const FAKE = fileURLToPath(new URL("./fixtures/fake-whisper.mjs", import.meta.url));

async function withAudio(run) {
  const dir = mkdtempSync(join(tmpdir(), "voice-"));
  const audio = join(dir, "voice.oga");
  writeFileSync(audio, "голос");
  try { await run(audio, dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const fake = (mode, extra = {}) => ({ python: process.execPath, script: FAKE, env: { ...process.env, FAKE_WHISPER: mode }, ...extra });

test("текст голосового; язык передаётся, чужой — «auto»", () => withAudio(async (audio) => {
  assert.equal(await transcribeVoice(audio, fake("ok", { language: "en" })), "услышано: голос (en)");
  assert.equal(await transcribeVoice(audio, fake("ok")), "услышано: голос (ru)", "по умолчанию русский, как было у Codex");
  assert.equal(await transcribeVoice(audio, fake("ok", { language: "en; rm -rf" })), "услышано: голос (auto)");
}));

test("не вышло — исключение с понятной причиной", () => withAudio(async (audio) => {
  await assert.rejects(transcribeVoice(audio, fake("no-module")), /не установлен faster-whisper/);
  await assert.rejects(transcribeVoice(audio, fake("silence")), /речь не распознана/);
  await assert.rejects(transcribeVoice(audio, fake("garbage")), /непонятный ответ/);
  await assert.rejects(transcribeVoice(audio, fake("hang", { timeoutMs: 300 })), /не уложилась/);
  await assert.rejects(transcribeVoice(audio, { python: join(tmpdir(), "нет-такого-python.exe"), script: FAKE }), /нужен Python с faster-whisper/);
}));

test("скрипт расшифровки — для всех систем и с выбором языка", () => {
  const py = readFileSync(SCRIPT, "utf8");
  assert.match(py, /msvcrt/);
  assert.match(py, /fcntl/);
  assert.match(py, /--language/);
  assert.doesNotMatch(py, /^import msvcrt/m, "msvcrt не грузится на Linux и macOS");
  assert.deepEqual([defaultPython("win32"), defaultPython("linux"), defaultPython("darwin")], ["python", "python3", "python3"]);
  const bridge = readFileSync(new URL("../codex-bridge/bridge.mjs", import.meta.url), "utf8");
  assert.match(bridge, /process\.env\.CODEX_TELEGRAM_PYTHON\?\.trim\(\) \|\| process\.env\.AGENT_CONSOLE_PYTHON\?\.trim\(\) \|\| defaultPython\(\)/, "мост — Python как у Claude");
  assert.match(bridge, /transcribeVoice\(path, \{ python, language: voiceLanguage\(\) \}\)/, "мост — через общий модуль, на языке панели");
  assert.doesNotMatch(bridge, /function transcribeVoice/);
});
