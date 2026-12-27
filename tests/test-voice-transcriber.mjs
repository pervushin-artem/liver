// Расшифровка голосовых (codex-bridge/voice-transcriber.mjs): одна для моста Codex и роутера
// чатов Claude. Вместо Python — заглушка tests/fixtures/fake-whisper.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
// Проверка не трогает живые данные: замок — во временной папке, whisper.cpp не ищется.
const LOCK_DIR = mkdtempSync(join(tmpdir(), "voice-lock-"));
test.after(() => rmSync(LOCK_DIR, { recursive: true, force: true }));
const fake = (mode, extra = {}) => ({ python: process.execPath, script: FAKE, env: { ...process.env, FAKE_WHISPER: mode }, whisper: false, lockFile: join(LOCK_DIR, "voice.lock"), ...extra });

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
  await assert.rejects(transcribeVoice(audio, { python: join(tmpdir(), "нет-такого-python.exe"), script: FAKE, whisper: false, lockFile: join(LOCK_DIR, "voice.lock") }), /нужен Python с faster-whisper/);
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

test("whisper.cpp: голосовое Opus декодируется и идёт в whisper-cli; язык, потоки, пустой ответ", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-cpp-"));
  try {
    const { copyFileSync } = await import("node:fs");
    const voice = join(dir, "v.oga");
    copyFileSync(new URL("./fixtures/tone-1s.opus.ogg", import.meta.url), voice);
    const log = join(dir, "args.json");
    const script = join(dir, "fake-cli.mjs");
    writeFileSync(script, `import { writeFileSync, readFileSync } from "node:fs";
const a = process.argv.slice(2); writeFileSync(${JSON.stringify(log)}, JSON.stringify(a));
const wav = readFileSync(a[a.indexOf("-f") + 1]);
process.stdout.write(process.env.FAKE_CLI === "blank" ? " [BLANK_AUDIO]\\n" : " Привет,\\n мир " + wav.readUInt32LE(24) + "\\n");`);
    const engine = { cliPath: process.execPath, cliPrefix: [script], modelPath: join(dir, "m.bin"), libDir: dir, dir };
    const { whisperThreads } = await import("../codex-bridge/voice-transcriber.mjs");
    const text = await transcribeVoice(voice, { whisper: engine, lockFile: join(dir, "l"), language: "en" });
    assert.equal(text, "Привет, мир 16000", "WAV 16 кГц, текст в одну строку");
    const args = JSON.parse(readFileSync(log, "utf8"));
    assert.deepEqual(args.slice(args.indexOf("-l"), args.indexOf("-l") + 2), ["-l", "en"]);
    assert.equal(args[args.indexOf("-t") + 1], String(whisperThreads()));
    assert.ok(!readFileSync(log, "utf8").includes("v.oga\""), "в whisper-cli идёт WAV, а не Opus");
    await assert.rejects(transcribeVoice(voice, { whisper: engine, lockFile: join(dir, "l"), env: { ...process.env, FAKE_CLI: "blank" } }), /речь не распознана/);
    assert.ok(!existsSync(`${voice}.16k.wav`), "временный WAV убран");
    assert.deepEqual([whisperThreads(1), whisperThreads(4), whisperThreads(32)], [1, 2, 4]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("whisper.cpp не читает mp4/m4a — тогда запасной faster-whisper; замок: ждём живого, снимаем мёртвый", async () => {
  const { takeLock, whisperReads } = await import("../codex-bridge/voice-transcriber.mjs");
  const dir = mkdtempSync(join(tmpdir(), "voice-lock-t-"));
  try {
    const m4a = join(dir, "a.m4a");
    writeFileSync(m4a, "голос");
    assert.equal(whisperReads(m4a), false);
    assert.equal(whisperReads(join(dir, "x.mp3")), true);
    const engine = { cliPath: join(dir, "never.exe"), modelPath: "m", libDir: dir, dir };
    assert.equal(await transcribeVoice(m4a, { ...fake("ok"), whisper: engine }), "услышано: голос (ru)");

    const file = join(dir, "voice.lock");
    writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now() }));
    const release = await takeLock(file, { waitMs: 1000 });
    assert.equal(JSON.parse(readFileSync(file, "utf8")).pid, process.pid, "мёртвый держатель — замок наш");
    await assert.rejects(takeLock(file, { waitMs: 400, pollMs: 50 }), /занята/);
    release();
    const again = await takeLock(file, { waitMs: 400 });
    again();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("установленный whisper.cpp берётся, только если программа та же, что поставила панель (sha)", async () => {
  const { installedWhisper } = await import("../codex-bridge/voice-transcriber.mjs");
  const { createHash } = await import("node:crypto");
  const { mkdirSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "voice-inst-"));
  try {
    mkdirSync(join(dir, "engine", "e"), { recursive: true });
    mkdirSync(join(dir, "models"), { recursive: true });
    writeFileSync(join(dir, "engine", "e", "whisper-cli"), "engine v1");
    writeFileSync(join(dir, "models", "m.bin"), "model");
    const good = createHash("sha256").update("engine v1").digest("hex");
    const marker = (sha) => writeFileSync(join(dir, "installed.json"), JSON.stringify({ version: "1.9.6", cli: "engine/e/whisper-cli", model: "models/m.bin", cliSha256: sha }));
    const env = { ...process.env, AGENT_CONSOLE_VOICE_DIR: dir };
    marker(good);
    assert.equal((await installedWhisper(env))?.version, "1.9.6");
    marker("0".repeat(64));
    writeFileSync(join(dir, "engine", "e", "whisper-cli"), "engine v2 подменён");
    assert.equal(await installedWhisper(env), null, "подменённая программа не запускается");
    assert.equal(await installedWhisper({ ...process.env, AGENT_CONSOLE_VOICE_DIR: join(dir, "нет") }), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
