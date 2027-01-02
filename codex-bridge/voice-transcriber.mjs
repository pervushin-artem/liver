// Расшифровка голосовых на этом компьютере. Одна для моста Codex, роутера чатов Claude и
// плагина общего режима (через transcribe-voice.mjs): копии разошлись бы. Звук никуда не
// отправляется.
//
// Два способа. Основной — whisper.cpp, который ставит сама панель (console-core/voice-runtime.mjs):
// Ogg/Opus голосовых декодируем сами (ogg-opus.mjs), wav/mp3/flac whisper-cli читает сам, а
// остальное (кружки mp4, m4a) ffmpeg перекладывает во временный WAV 16 кГц моно — ffmpeg едет с
// установочным файлом (console-core/platform/bundled.mjs), свой у человека главнее. Запасной —
// transcribe_voice.py (faster-whisper, системный Python): нет whisper.cpp или ffmpeg файл не
// прочёл. Расшифровки на машине идут по одной (замок voice.lock): две модели разом съели бы
// память и процессор.

import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, rmSync, statSync, writeSync } from "node:fs";
import { constants as osConstants, setPriority } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { StaleCodeError, lazyImport } from "../console-core/lazy-import.mjs";
import { AUDIO_INPUT_ARGS } from "../console-core/media-input.mjs";
import { bundledPath } from "../console-core/platform/bundled.mjs";
import { pidAlive } from "../console-core/platform/processes.mjs";
import { tr } from "./bridge-texts.mjs";
import { delay } from "./bridge-util.mjs";
import { childEnv } from "./child-env.mjs";

export const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "transcribe_voice.py");
export const TIMEOUT_MS = 10 * 60 * 1000;
/** Модули распознавания — по первому голосовому; обновились под живым процессом — так и сказано. */
const late = (load) => lazyImport(load, { t: tr });
const LANGUAGE_RE = /^([a-z]{2,3}|auto)$/;

export function defaultPython(platform = process.platform) {
  return platform === "win32" ? "python" : "python3";
}

/**
 * Текст голосового. Не вышло (нет Python или faster-whisper, нет модели, тишина, таймаут) —
 * исключение с понятной причиной: вызывающий решает, что сказать агенту.
 * ffmpeg — имя или путь программы, [программа, …аргументы перед своими] (проверки) или false.
 * plan — только для проверок: на чём расшифровать (по умолчанию console-core/voice-gpu.mjs, voiceRun).
 */
export async function transcribeVoice(path, { python = defaultPython(), script = SCRIPT, language = "ru", timeoutMs = TIMEOUT_MS, env = process.env, whisper = "auto", lockFile = null, waitMs = TIMEOUT_MS, plan = undefined, ffmpeg = "ffmpeg" } = {}) {
  const lang = LANGUAGE_RE.test(String(language)) ? String(language) : "auto";
  const engine = whisper === "auto" ? await installedWhisper(env) : whisper || null;
  const lock = lockFile ?? (engine?.dir ? join(engine.dir, "voice.lock") : await defaultLockFile(env));
  // Под замком — до двух шагов (перевод в WAV и расшифровка): срок замка — оба, иначе на долгом
  // ролике второй процесс счёл бы замок брошенным и запустил вторую модель рядом.
  const convertMs = Math.min(timeoutMs, CONVERT_MS);
  const release = lock ? await takeLock(lock, { waitMs, staleMs: timeoutMs + convertMs + 60_000 }) : () => {};
  try {
    sweepTempWav(dirname(path));
    if (engine && whisperReads(path)) return await whisperText(path, engine, { language: lang, timeoutMs, env, plan });
    const wav = engine && ffmpeg ? await ffmpegWav(path, ffmpeg, { timeoutMs: convertMs, env }) : null;
    if (wav) {
      try { return await whisperText(wav, engine, { language: lang, timeoutMs, env, plan }); } finally { rmSync(wav, { force: true }); }
    }
    return await pythonText(path, { python, script, lang, timeoutMs, env });
  } finally { release(); }
}

/**
 * Временные WAV (`*.16k.wav`), брошенные упавшим процессом, — мусор рядом с голосовыми: убираем
 * старше часа (живая расшифровка столько не идёт, и она под тем же замком). Не бросает.
 */
export function sweepTempWav(dir, { now = Date.now(), maxAgeMs = 3_600_000 } = {}) {
  let names = [];
  try { names = readdirSync(dir); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith(".16k.wav")) continue;
    const file = join(dir, name);
    try { if (now - statSync(file).mtimeMs > maxAgeMs) { rmSync(file, { force: true }); removed += 1; } } catch { /* уже нет */ }
  }
  return removed;
}

// --- whisper.cpp ----------------------------------------------------------------------------

/** Установленный панелью whisper.cpp: {cliPath, modelPath, libDir, dir} или null. Бросает только
 *  StaleCodeError: whisper.cpp стоит, но агенту нужен перезапуск, — искать Python незачем. */
export async function installedWhisper(env = process.env) {
  try {
    const { voiceStatus } = await late(() => import("../console-core/voice-runtime.mjs"));
    const status = voiceStatus({ env });
    if (status.state !== "installed") return null;
    // Программа та же, что поставила панель (sha из installed.json): подменённую не запускаем.
    return (await sameProgram(status.cliPath, status.cliSha256)) ? status : null;
  } catch (error) {
    if (error instanceof StaleCodeError) throw error;
    return null;
  }
}
const verified = new Set();

async function defaultLockFile(env) {
  try { const { runtimeDir } = await late(() => import("../console-core/paths.mjs")); return join(runtimeDir("voice", env), "voice.lock"); }
  catch (error) {
    if (error instanceof StaleCodeError) throw error;
    return null;
  }
}

const DIRECT = new Set([".wav", ".mp3", ".flac"]);
/** Что whisper.cpp прочтёт: Ogg/Opus (по заголовку) — через наш декодер, wav/mp3/flac — сам. */
export function whisperReads(path) {
  if (DIRECT.has(extname(path).toLowerCase())) return true;
  try {
    const fd = openSync(path, "r");
    const head = Buffer.alloc(64);
    try { readSync(fd, head, 0, head.length, 0); } finally { closeSync(fd); }
    return head.toString("latin1", 0, 4) === "OggS" && head.includes("OpusHead");
  } catch { return false; }
}

/** Перевод в WAV — секунды даже для часа звука; срок отдельно от расшифровки. */
const CONVERT_MS = 120_000;
/** Сколько звука расшифровываем из ролика или аудио: 30 минут (≈58 МБ WAV). */
const MAX_AUDIO_S = 1800;
const MAX_WAV_BYTES = 64 * 1024 * 1024;

/**
 * Звук файла → WAV 16 кГц моно рядом с ним (путь) или null: нет ffmpeg, файл не прочёлся, нет
 * звука. Вызывающий удаляет WAV сам; при сбое здесь недоделанный убран.
 */
export async function ffmpegWav(path, ffmpeg = "ffmpeg", { timeoutMs = TIMEOUT_MS, env = process.env } = {}) {
  const [program, ...prefix] = Array.isArray(ffmpeg) ? ffmpeg : [ffmpeg];
  const out = `${path}.16k.wav`;
  try {
    // Не больше MAX_AUDIO_S звука и MAX_WAV_BYTES на диске: маленький файл из Telegram может
    // развернуться в гигабайты; без метаданных — заголовок ровно 44 байта.
    await runText(program, [...prefix, "-v", "error", "-nostdin", "-y", ...AUDIO_INPUT_ARGS, "-i", path, "-vn", "-t", String(MAX_AUDIO_S), "-map_metadata", "-1", "-fflags", "+bitexact", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-fs", String(MAX_WAV_BYTES), "-f", "wav", out], {
      cwd: dirname(path), env: withPath(env, bundledPath), timeoutMs, missing: "нет ffmpeg",
    });
    if (statSync(out).size <= 44 + 3200) throw new Error("в файле нет звука"); // заголовок и меньше 0,1 с
    return out;
  } catch {
    rmSync(out, { force: true });
    return null;
  }
}

/** Окружение со своими программами в PATH; на Windows имя переменной бывает «Path». */
function withPath(env, extend) {
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  return { ...env, [key]: extend(env[key] ?? "") };
}

/**
 * На чём расшифровать (console-core/voice-gpu.mjs, voiceRun): видеокарта, если сборка для неё
 * стоит, не падала и видеокарта свободна; иначе процессор с ограничением потоков. Подменённую
 * программу для видеокарты не запускаем (sha из gpu.json).
 */
async function defaultPlan(engine) {
  const { voiceRun } = await late(() => import("../console-core/voice-gpu.mjs"));
  return voiceRun(engine, { verify: sameProgram });
}
/** План не сложился (папку видеокарты как раз ставят заново, модуль не загрузился) — процессор. */
async function safePlan(plan, engine) {
  try { return await plan(engine); } catch (error) {
    if (error instanceof StaleCodeError) throw error;
    const { chooseRun, voiceThreads } = await late(() => import("../console-core/voice-gpu.mjs"));
    return chooseRun({ status: engine, gpu: { state: "missing" }, threads: voiceThreads() });
  }
}
async function sameProgram(path, sha) {
  const stamp = `${path}:${statSync(path).mtimeMs}`;
  if (verified.has(stamp)) return true;
  const { sha256File } = await late(() => import("../console-core/download.mjs"));
  if (sha && (await sha256File(path)) !== sha) return false;
  verified.add(stamp);
  return true;
}

/** Сборка для видеокарты упала: запомнить (следующие — сразу на процессор) и что шло последним. */
async function noteRun(engine, run, { failedWith = null } = {}) {
  try {
    const gpu = await late(() => import("../console-core/voice-gpu.mjs"));
    if (failedWith) gpu.markGpuFailed(engine.dir, { backend: run.backend, error: failedWith });
    gpu.noteLastRun(engine.dir, failedWith ? { ...run.fallback, fellBack: true } : run);
  } catch { /* отметку не записать — следующая расшифровка решит заново, текст важнее */ }
}

async function whisperText(path, engine, { language, timeoutMs, env, plan = defaultPlan }) {
  let input = path;
  let temp = null;
  if (!DIRECT.has(extname(path).toLowerCase())) {
    const { oggOpusToWav } = await late(() => import("./ogg-opus.mjs"));
    temp = `${path}.16k.wav`;
    await oggOpusToWav(path, temp);
    input = temp;
  }
  try {
    const run = await safePlan(plan, engine);
    // cliPrefix — только для проверок: whisper-cli-заглушка на Node ([скрипт] перед аргументами).
    const attempt = (r, ms) => runText(r.cliPath, [...(r.cliPrefix ?? engine.cliPrefix ?? []), "-m", engine.modelPath, "-f", input, "-l", language, "-t", String(r.threads), ...(r.args ?? []), "-nt", "-np"], {
      cwd: r.libDir, env, extra: libEnv(r.libDir, env), timeoutMs: ms, missing: "не найдена программа распознавания: переустановите его в панели", low: true,
    });
    let out;
    if (run.kind === "gpu" && run.fallback) {
      // Видеокарта: треть срока; не вышло (драйвер, нехватка памяти, зависла) — то же голосовое
      // сразу на процессоре в оставшееся время. Сбой видеокарты запоминается, только если на
      // процессоре вышло: иначе виновата не она (испорченный файл, нет модели).
      const started = Date.now();
      let failedWith = null;
      try { out = await attempt(run, Math.floor(timeoutMs / 3)); } catch (error) { failedWith = String(error?.message ?? error); }
      if (failedWith === null) await noteRun(engine, run);
      else {
        out = await attempt(run.fallback, Math.max(1000, timeoutMs - (Date.now() - started)));
        await noteRun(engine, run, { failedWith });
      }
    } else {
      out = await attempt(run, timeoutMs);
      await noteRun(engine, run);
    }
    const text = out.replace(/\s+/g, " ").trim();
    if (!text || /^\[(BLANK_AUDIO|музыка|music)\]$/i.test(text)) throw new Error("речь не распознана");
    return text;
  } finally { if (temp) rmSync(temp, { force: true }); }
}

/** Библиотеки whisper.cpp лежат рядом с программой: на Linux — подсказка загрузчику. */
function libEnv(libDir, env) {
  return process.platform === "linux" ? { LD_LIBRARY_PATH: [libDir, env.LD_LIBRARY_PATH].filter(Boolean).join(":") } : {};
}

function runText(program, args, { cwd, env, extra = {}, timeoutMs, missing, low = false }) {
  return new Promise((ok, fail) => {
    const child = spawn(program, args, { cwd, env: childEnv(env, extra), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    // Расшифровка уступает процессор тому, что человек делает сейчас.
    if (low && child.pid) { try { setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL); } catch { /* приоритет не сменить — работает с обычным */ } }
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill(); fail(new Error(`расшифровка не уложилась в ${Math.round(timeoutMs / 60000)} мин`)); }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr = (stderr + c).slice(-4000); });
    child.on("error", (error) => { clearTimeout(timer); fail(new Error(error.code === "ENOENT" ? missing : error.message)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return fail(new Error(stderr.trim().split(/\r?\n/).at(-1) || `код выхода ${code}`));
      ok(stdout);
    });
  });
}

// --- замок: одна расшифровка на машине --------------------------------------------------------

/** Взять замок (файл с pid и временем). Устаревший — у мёртвого процесса или старше staleMs. */
export async function takeLock(file, { waitMs = TIMEOUT_MS, staleMs = TIMEOUT_MS + 60_000, pollMs = 300, now = Date.now } = {}) {
  const until = now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(file, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, at: now() }));
      closeSync(fd);
      return () => { try { const held = JSON.parse(readFileSync(file, "utf8")); if (held.pid === process.pid) rmSync(file, { force: true }); } catch { /* уже нет */ } };
    } catch (error) {
      if (error.code === "ENOENT") { try { mkdirSync(dirname(file), { recursive: true }); continue; } catch { return () => {}; } }
      if (error.code !== "EEXIST") return () => {}; // замок не взять (права) — не повод не расшифровать
    }
    let held = null;
    try { held = JSON.parse(readFileSync(file, "utf8")); } catch { /* пишется прямо сейчас или испорчен */ }
    const age = held?.at ? now() - held.at : (() => { try { return now() - statSync(file).mtimeMs; } catch { return 0; } })();
    if ((held?.pid && !pidAlive(held.pid)) || age > staleMs) { rmSync(file, { force: true }); continue; }
    if (now() >= until) throw new Error("расшифровка занята другим голосовым дольше обычного");
    await delay(pollMs);
  }
}

// --- faster-whisper (запасной путь) -----------------------------------------------------------

function pythonText(path, { python, script, lang, timeoutMs, env }) {
  return new Promise((resolveText, reject) => {
    const child = spawn(python, [script, path, "--language", lang], {
      cwd: dirname(script), env: childEnv(env, { PYTHONUTF8: "1" }), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`расшифровка не уложилась в ${Math.round(timeoutMs / 60000)} мин`)); }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(error.code === "ENOENT" ? `не найден ${python}: для расшифровки нужен Python с faster-whisper` : error.message));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const last = stderr.trim().split(/\r?\n/).at(-1) ?? "";
        return reject(new Error(/No module named .faster_whisper/.test(stderr) ? "не установлен faster-whisper (pip install faster-whisper)" : last || `код выхода ${code}`));
      }
      try {
        const text = String(JSON.parse(stdout).text ?? "").trim();
        if (!text) throw new Error("речь не распознана");
        resolveText(text);
      } catch (error) {
        reject(new Error(error instanceof SyntaxError ? "непонятный ответ расшифровки" : error.message));
      }
    });
  });
}

/**
 * Что агент получает вместо голосового — одинаково у роутера чатов, моста Codex и плагина
 * общего режима. Агенту всегда видно, что это было голосовое, где лежит файл и что
 * расшифровка автоматическая: имя, число или слово могли распознаться неверно, и тогда
 * агент сам решает — переслушать файл другим способом или переспросить (принцип владельца:
 * панель помогает агенту, а не ограничивает его). Сбой расшифровки — не тупик: причина и
 * файл.
 */
export function voiceNote({ text = "", path = "", error = "" } = {}) {
  const file = path ? ` Файл: ${path}` : " Файл можно скачать download_attachment.";
  if (text) return `[голосовое сообщение — ниже расшифровка, сделанная на этом компьютере автоматически: в словах, именах и числах она может ошибаться. Если что-то неясно или важно, переслушай файл или уточни у отправителя.${file}]
${text}`;
  return `[голосовое сообщение — расшифровать не вышло${error ? ` (${error})` : ""}. Послушай его другим способом или попроси отправителя написать текстом.${file}]`;
}
