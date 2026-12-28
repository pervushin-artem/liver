// Расшифровка голосовых (codex-bridge/voice-transcriber.mjs): одна для моста Codex и роутера
// чатов Claude. Вместо Python — заглушка tests/fixtures/fake-whisper.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

test("whisper.cpp: голосовое Opus декодируется и идёт в whisper-cli; язык, потоки, без видеокарты — процессор, пустой ответ", async () => {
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
    const { voiceThreads, LAST_RUN } = await import("../console-core/voice-gpu.mjs");
    const text = await transcribeVoice(voice, { whisper: engine, lockFile: join(dir, "l"), language: "en" });
    assert.equal(text, "Привет, мир 16000", "WAV 16 кГц, текст в одну строку");
    const args = JSON.parse(readFileSync(log, "utf8"));
    assert.deepEqual(args.slice(args.indexOf("-l"), args.indexOf("-l") + 2), ["-l", "en"]);
    assert.equal(args[args.indexOf("-t") + 1], String(voiceThreads()));
    assert.ok(args.includes("-ng"), "сборки для видеокарты нет (gpu.json) — процессор, видеокарта не трогается");
    assert.equal(JSON.parse(readFileSync(join(dir, LAST_RUN), "utf8")).kind, "cpu", "Настройки знают, на чём шло последнее");
    assert.ok(!readFileSync(log, "utf8").includes("v.oga\""), "в whisper-cli идёт WAV, а не Opus");
    await assert.rejects(transcribeVoice(voice, { whisper: engine, lockFile: join(dir, "l"), env: { ...process.env, FAKE_CLI: "blank" } }), /речь не распознана/);
    assert.ok(!existsSync(`${voice}.16k.wav`), "временный WAV убран");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Видеокарта упала (драйвер, нехватка памяти): то же голосовое сразу на процессоре, сбой
// запомнен — следующее идёт на процессор без попытки. Настоящей видеокарты здесь нет: обе
// «программы» — заглушки на Node.
test("видеокарта упала — то же голосовое на процессоре, сбой запомнен, следующее сразу на процессоре", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-gpu-"));
  try {
    const voice = join(dir, "v.wav");
    writeFileSync(voice, "RIFF");
    const calls = join(dir, "calls.txt");
    const stub = (name, body) => { const p = join(dir, `${name}.mjs`); writeFileSync(p, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(calls)}, "${name} " + process.argv.slice(2).join(" ") + "\\n"); ${body}`); return p; };
    const gpuCli = stub("gpu", "process.stderr.write('CUDA error: no kernel image is available for execution on the device\\n'); process.exit(1);");
    const cpuCli = stub("cpu", "process.stdout.write(' текст с процессора\\n');");
    const engine = { cliPath: process.execPath, cliPrefix: [cpuCli], modelPath: join(dir, "m.bin"), libDir: dir, dir };
    const { GPU_FAILED, chooseRun, gpuFailure, lastRun } = await import("../console-core/voice-gpu.mjs");
    // Решение — настоящей chooseRun: сборка CUDA стоит, отметки сбоя нет, видеокарта свободна.
    const plan = async () => {
      const run = chooseRun({ status: engine, gpu: { state: "installed", backend: "cuda", cliPath: process.execPath, libDir: dir, device: { index: 1, name: "GPU" } }, failed: gpuFailure(dir), free: { free: true }, threads: 3 });
      return run.kind === "gpu" ? { ...run, cliPrefix: [gpuCli] } : run;
    };
    const opts = { whisper: engine, lockFile: join(dir, "l"), plan };
    assert.equal(await transcribeVoice(voice, opts), "текст с процессора");
    const first = readFileSync(calls, "utf8").trim().split("\n");
    assert.equal(first.length, 2);
    assert.match(first[0], /^gpu .* -t 3 -dev 1 -nt -np$/, "видеокарта — с выбранным устройством и тем же пределом потоков");
    assert.match(first[1], /^cpu .* -t 3 -ng -nt -np$/, "повтор — на процессоре");
    assert.match(gpuFailure(dir).error, /no kernel image/, "сбой записан словами программы");
    assert.equal(gpuFailure(dir).backend, "cuda");
    assert.deepEqual([lastRun(dir).kind, lastRun(dir).fellBack], ["cpu", true]);
    writeFileSync(calls, "");
    assert.equal(await transcribeVoice(voice, opts), "текст с процессора");
    assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n").map((l) => l.split(" ")[0]), ["cpu"], "второе — сразу на процессор, без попытки на видеокарте");
    assert.equal(lastRun(dir).reason, "failed");
    // Не вышло и на процессоре — виновата не видеокарта (испорченный файл): сбой ей не пишется.
    rmSync(join(dir, GPU_FAILED), { force: true });
    const badCpu = stub("bad", "process.stderr.write('failed to read audio\\n'); process.exit(2);");
    await assert.rejects(transcribeVoice(voice, { ...opts, whisper: { ...engine, cliPrefix: [badCpu] } }), /read audio/);
    assert.equal(gpuFailure(dir), null, "сбой видеокарты записан, только если процессор справился");
    // План не сложился (папку видеокарты ставят заново) — процессор, а не отказ.
    writeFileSync(calls, "");
    assert.equal(await transcribeVoice(voice, { ...opts, plan: async () => { throw new Error("ENOENT"); } }), "текст с процессора");
    assert.match(readFileSync(calls, "utf8"), /^cpu .* -ng -nt -np\n$/);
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
    assert.equal(await transcribeVoice(m4a, { ...fake("ok"), whisper: engine, ffmpeg: false }), "услышано: голос (ru)");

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

// Кружок и m4a: ffmpeg (свой из установки или человека) кладёт WAV 16 кГц моно, его читает
// whisper.cpp; Python — только если ffmpeg файл не прочёл. Вместо ffmpeg — заглушка на Node.
test("кружок и m4a: ffmpeg → WAV 16 кГц → whisper.cpp; ffmpeg не справился — запасной Python", async () => {
  const { AUDIO_INPUT_ARGS } = await import("../console-core/media-input.mjs");
  const { ffmpegWav } = await import("../codex-bridge/voice-transcriber.mjs");
  const dir = mkdtempSync(join(tmpdir(), "voice-ff-"));
  try {
    const log = join(dir, "ffmpeg.json");
    const fakeFfmpeg = join(dir, "fake-ffmpeg.mjs");
    writeFileSync(fakeFfmpeg, `import { writeFileSync } from "node:fs";
const a = process.argv.slice(2); writeFileSync(${JSON.stringify(log)}, JSON.stringify(a));
if (process.env.FAKE_FFMPEG === "fail") { process.stderr.write("Invalid data found when processing input\\n"); process.exit(1); }
const rate = Number(a[a.indexOf("-ar") + 1]); const samples = process.env.FAKE_FFMPEG === "empty" ? 0 : rate;
const wav = Buffer.alloc(44 + samples * 2); wav.write("RIFF", 0); wav.writeUInt32LE(36 + samples * 2, 4); wav.write("WAVEfmt ", 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(Number(a[a.indexOf("-ac") + 1]), 22); wav.writeUInt32LE(rate, 24);
wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(samples * 2, 40);
writeFileSync(a.at(-1), wav);`);
    const cliLog = join(dir, "cli.json");
    const fakeCli = join(dir, "fake-cli.mjs");
    writeFileSync(fakeCli, `import { readFileSync, writeFileSync } from "node:fs";
const a = process.argv.slice(2); const f = a[a.indexOf("-f") + 1]; writeFileSync(${JSON.stringify(cliLog)}, JSON.stringify(f));
const wav = readFileSync(f); process.stdout.write(" кружок " + wav.readUInt32LE(24) + " " + wav.readUInt16LE(22) + "\\n");`);
    const engine = { cliPath: process.execPath, cliPrefix: [fakeCli], modelPath: join(dir, "m.bin"), libDir: dir, dir };
    const note = join(dir, "note.mp4");
    writeFileSync(note, "не звук");
    const ffmpeg = [process.execPath, fakeFfmpeg];
    const options = (mode) => ({ ...fake("ok"), whisper: engine, ffmpeg, env: { ...process.env, FAKE_WHISPER: "ok", FAKE_FFMPEG: mode } });

    assert.equal(await transcribeVoice(note, options("ok")), "кружок 16000 1", "whisper.cpp получил WAV 16 кГц моно");
    const args = JSON.parse(readFileSync(log, "utf8"));
    const input = args.indexOf("-i");
    assert.equal(args[input + 1], note);
    assert.deepEqual(args.slice(input - AUDIO_INPUT_ARGS.length, input), AUDIO_INPUT_ARGS, "защита входа стоит перед файлом");
    assert.ok(args.includes("-vn") && args.includes("-nostdin"));
    // Маленький файл не разворачивается в гигабайты: срок звука и размер WAV ограничены.
    assert.equal(args[args.indexOf("-t") + 1], "1800");
    assert.ok(Number(args[args.indexOf("-fs") + 1]) <= 64 * 1024 * 1024);
    assert.ok(args.includes("+bitexact"), "без метаданных: заголовок WAV — 44 байта");
    assert.equal(JSON.parse(readFileSync(cliLog, "utf8")), `${note}.16k.wav`);
    assert.ok(!existsSync(`${note}.16k.wav`), "временный WAV убран");

    // ffmpeg не прочёл, звука нет, ffmpeg нет вовсе — расшифровывает запасной Python, WAV не остаётся.
    for (const mode of ["fail", "empty"]) {
      assert.equal(await transcribeVoice(note, options(mode)), "услышано: не звук (ru)", mode);
      assert.ok(!existsSync(`${note}.16k.wav`), mode);
    }
    assert.equal(await transcribeVoice(note, { ...options("ok"), ffmpeg: join(dir, "нет-ffmpeg") }), "услышано: не звук (ru)");
    assert.equal(await ffmpegWav(note, join(dir, "нет-ffmpeg")), null);
    // Без whisper.cpp ffmpeg не зовётся: Python читает кружок сам.
    rmSync(log);
    assert.equal(await transcribeVoice(note, { ...options("ok"), whisper: false }), "услышано: не звук (ru)");
    assert.ok(!existsSync(log));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

let realFfmpeg = true;
try { execFileSync("ffmpeg", ["-version"], { windowsHide: true, stdio: "ignore" }); } catch { realFfmpeg = false; }

test("настоящий ffmpeg: m4a → WAV 16 кГц моно; список воспроизведения под видом m4a не открывается", { skip: realFfmpeg ? false : "нет ffmpeg", timeout: 60_000 }, async () => {
  const { ffmpegWav } = await import("../codex-bridge/voice-transcriber.mjs");
  const dir = mkdtempSync(join(tmpdir(), "voice-ffr-"));
  try {
    const m4a = join(dir, "a.m4a");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1:sample_rate=44100", "-ac", "2", "-c:a", "aac", m4a], { windowsHide: true });
    const wav = await ffmpegWav(m4a);
    assert.ok(wav, "WAV не собран");
    const head = readFileSync(wav);
    assert.deepEqual([head.toString("latin1", 0, 4), head.readUInt16LE(22), head.readUInt32LE(24)], ["RIFF", 1, 16000]);
    rmSync(wav);
    const list = join(dir, "b.m4a");
    writeFileSync(list, "ffconcat version 1.0\nfile 'a.m4a'\n");
    assert.equal(await ffmpegWav(list), null, "ffconcat открыл соседний файл");
    assert.ok(!existsSync(`${list}.16k.wav`));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("брошенный упавшим процессом временный WAV убирается при следующей расшифровке, свежий и чужие файлы — нет", async () => {
  const { sweepTempWav } = await import("../codex-bridge/voice-transcriber.mjs");
  const { utimesSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "voice-sweep-"));
  try {
    const old = join(dir, "a.oga.16k.wav"), fresh = join(dir, "b.oga.16k.wav"), voice = join(dir, "a.oga");
    for (const f of [old, fresh, voice]) writeFileSync(f, "x");
    const hourAgo = (Date.now() - 2 * 3_600_000) / 1000;
    utimesSync(old, hourAgo, hourAgo); utimesSync(voice, hourAgo, hourAgo);
    assert.equal(sweepTempWav(dir), 1);
    assert.equal(existsSync(old), false);
    assert.ok(existsSync(fresh) && existsSync(voice));
    assert.equal(sweepTempWav(join(dir, "нет")), 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
