// Распознавание голоса, которое панель ставит сама (решение владельца 26.12.2026): whisper.cpp
// закреплённой сборки и модель — в <Liver>/data/runtime/voice (paths.mjs runtimeDir), без Python
// и ffmpeg, на всех шести целях. Что и откуда — console-core/voice-parts.json: у каждой части
// адреса и sha256; не совпало — ничего не ставится.
//
// Установка панели — это установлено всё (владелец, 27.12.2026): установщик везёт архив движка и
// модель в <программа>/runtime/voice-seed (tools/build-package.mjs, prepareSeed), и при первом
// запуске панель ставит их оттуда, без сети. Обновление ставит части новой версии до перехода на
// неё (update.mjs). Запуск панели чинит пропавшее или испорченное (ensureVoice).
//
// Порядок установки — ради Windows: свежий exe держит антивирус, поэтому папку движка не
// переименовываем, а распаковываем сразу на место; установка считается сделанной, только
// когда последним записан installed.json. Обрыв посередине — при следующей попытке
// недоделанное стирается (*.part и папка без installed.json).

import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { machine } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { download, sha256File } from "./download.mjs";
import { runtimeDir } from "./paths.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке

export const PARTS_FILE = join(dirname(fileURLToPath(import.meta.url)), "voice-parts.json");
export const MARKER = "installed.json";
/** Владелец сам убрал распознавание (кнопка «Удалить»): само обратно не ставится. */
export const OFF_MARKER = "removed.json";
/** Части из установщика (tools/build-package.mjs): архив движка и модель — ставятся без сети. */
export const SEED_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "runtime", "voice-seed");
const SPARE_BYTES = 200 * 1024 * 1024; // запас на диске сверх скачиваемого

export function readParts(file = PARTS_FILE) {
  return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

/**
 * Цель сборки. На Windows ARM панель может работать на x64-Node (эмуляция) — процессор берём
 * у системы (os.machine), а не у Node: родная сборка быстрее эмулированной.
 */
export function voiceTarget(platform = process.platform, arch = process.arch, mach = safeMachine()) {
  const cpu = /^(arm64|aarch64)$/i.test(mach) ? "arm64" : arch;
  return `${platform}-${cpu === "arm64" ? "arm64" : cpu === "x64" ? "x64" : cpu}`;
}
function safeMachine() { try { return machine(); } catch { return ""; } }

const exe = (target) => (target.startsWith("win32") ? ".exe" : "");

/** Что установлено: {state: none|installed|broken, ...}. Не бросает. */
export function voiceStatus({ env = process.env, dir = runtimeDir("voice", env) } = {}) {
  const marker = join(dir, MARKER);
  if (!existsSync(marker)) return { state: "none", dir, removed: existsSync(join(dir, OFF_MARKER)) };
  let info;
  try { info = JSON.parse(readFileSync(marker, "utf8")); } catch { return { state: "broken", dir, reason: "marker" }; }
  const cli = resolve(dir, String(info.cli ?? ""));
  const model = resolve(dir, String(info.model ?? ""));
  for (const path of [cli, model]) {
    if (!isInside(dir, path) || !existsSync(path)) return { state: "broken", dir, reason: "missing", ...info };
  }
  return { state: "installed", dir, ...info, cliPath: cli, modelPath: model, libDir: dirname(cli) };
}

function isInside(root, path) {
  const rel = relative(resolve(root), resolve(path));
  return rel && !rel.startsWith("..") && !rel.includes(`..${sep}`) && !/^[a-zA-Z]:/.test(rel);
}

export { sha256File };

/** Стереть недоделанное: *.part и папки движка без отметки об установке. */
export function cleanPartial({ env = process.env, dir = runtimeDir("voice", env) } = {}) {
  if (!existsSync(dir)) return [];
  const removed = [];
  const walk = (d) => {
    for (const name of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, name.name);
      if (name.isDirectory()) walk(p);
      else if (name.name.endsWith(".part")) { rmSync(p, { force: true }); removed.push(p); }
    }
  };
  walk(dir);
  if (!existsSync(join(dir, MARKER))) {
    const engines = join(dir, "engine");
    if (existsSync(engines)) { rmSync(engines, { recursive: true, force: true }); removed.push(engines); }
  }
  return removed;
}

// Скачивание с докачкой и sha256 — общее с установщиком локальных моделей (download.mjs).
export { download };

const run = (program, args, options = {}) => new Promise((ok, fail) => {
  execFile(program, args, { windowsHide: true, timeout: 120_000, maxBuffer: 16 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
    if (error) { error.stderr = String(stderr ?? ""); fail(error); } else ok(String(stdout));
  });
});

async function extract(archive, into, platform) {
  mkdirSync(into, { recursive: true });
  // bsdtar Windows (System32) распаковывает и zip; на Linux zip не бывает — там tar.gz.
  const tar = platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
  await run(tar, ["-xf", archive, "-C", into]);
}

/** Окружение запуска whisper-cli: библиотеки рядом с программой. */
export function engineEnv(libDir, env = process.env, platform = process.platform) {
  const out = { ...env };
  if (platform === "linux") out.LD_LIBRARY_PATH = [libDir, env.LD_LIBRARY_PATH].filter(Boolean).join(":");
  if (platform === "darwin") out.DYLD_LIBRARY_PATH = [libDir, env.DYLD_LIBRARY_PATH].filter(Boolean).join(":");
  return out;
}

/**
 * Поставить движок и модель. onProgress({step: engine|model|check, done, total}).
 * Возвращает voiceStatus. Бросает {key} для панели: voice.error.<...>.
 */
export async function installVoice({
  env = process.env, dir = runtimeDir("voice", env), parts = readParts(), target = voiceTarget(), platform = process.platform,
  fetchImpl = fetch, onProgress = () => {}, probe = defaultProbe, freeBytes = defaultFreeBytes, seed = SEED_DIR,
} = {}) {
  const engine = parts.engine?.targets?.[target];
  if (!engine) throw voiceError("unsupported", { target });
  const [file, sha] = engine;
  const model = parts.model;
  mkdirSync(dir, { recursive: true });
  cleanPartial({ dir });
  const need = Number(engine[2] ?? 0) + Number(model.size ?? 0) + SPARE_BYTES;
  const free = freeBytes(dir);
  if (free !== null && free < need) throw voiceError("no_space", { need: Math.ceil(need / 1e6), free: Math.floor(free / 1e6) });

  const engineRoot = join(dir, "engine", `${parts.version}-${target}`);
  const archive = join(dir, "downloads", file);
  const urls = (base) => (Array.isArray(base) ? base : [base]);
  if (!(await fromSeed(seed, file, sha, archive))) {
    await firstOk(urls(parts.engine.base).map((b) => () => download(b + file, archive, sha, { fetchImpl, onProgress: (d, t) => onProgress({ step: "engine", done: d, total: t }) })));
  }
  rmSync(engineRoot, { recursive: true, force: true });
  await extract(archive, engineRoot, platform);
  rmSync(archive, { force: true });
  const cli = findFile(engineRoot, `whisper-cli${exe(target)}`);
  if (!cli) throw voiceError("broken_archive");
  if (platform === "darwin") { try { await run("xattr", ["-dr", "com.apple.quarantine", engineRoot]); } catch { /* метки нет — и не надо */ } }
  if (platform !== "win32") { try { await run("chmod", ["+x", cli]); } catch { /* права уже есть */ } }

  const modelPath = join(dir, "models", model.file);
  if ((!existsSync(modelPath) || (await sha256File(modelPath)) !== model.sha256) && !(await fromSeed(seed, model.file, model.sha256, modelPath))) {
    await firstOk(model.urls.map((u) => () => download(u, modelPath, model.sha256, { fetchImpl, size: model.size, onProgress: (d, t) => onProgress({ step: "model", done: d, total: t }) })));
  }
  onProgress({ step: "check", done: 0, total: 1 });
  try { await probe({ cli, model: modelPath, libDir: dirname(cli), platform }); }
  catch (error) {
    rmSync(engineRoot, { recursive: true, force: true });
    throw voiceError("probe_failed", { error: firstLine(error?.stderr || error?.message) });
  }
  const info = {
    version: parts.version, target, installedAt: new Date().toISOString(),
    cli: relative(dir, cli).split(sep).join("/"), model: relative(dir, modelPath).split(sep).join("/"),
    cliSha256: await sha256File(cli), modelSha256: model.sha256, modelName: model.name,
  };
  writeFileSync(join(dir, MARKER), `${JSON.stringify(info, null, 2)}\n`);
  rmSync(join(dir, OFF_MARKER), { force: true });
  // Прежние версии движка больше не нужны (отметка уже на новой) — не копим мусор.
  for (const old of readdirSync(join(dir, "engine"))) {
    if (old !== `${parts.version}-${target}`) { try { rmSync(join(dir, "engine", old), { recursive: true, force: true }); } catch { /* держит антивирус — уберётся в следующий раз */ } }
  }
  return voiceStatus({ dir });
}

/**
 * Взять часть из установщика: файл в seed с нужным sha256 переносится на место (на том же диске —
 * переименованием, иначе копией), чтобы 190 МБ модели не лежали дважды. Нет или не тот — false.
 */
async function fromSeed(seed, file, sha, dest) {
  if (!seed) return false;
  const source = join(seed, file);
  try {
    if (!existsSync(source) || (await sha256File(source)) !== sha) return false;
    mkdirSync(dirname(dest), { recursive: true });
    try { renameSync(source, dest); } catch { copyFileSync(source, dest); rmSync(source, { force: true }); }
    return (await sha256File(dest)) === sha;
  } catch { return false; }
}

/** Стоит ли то, что записано в voice-parts.json: та же версия, цель и модель. */
export function voiceCurrent(status, parts = readParts(), target = voiceTarget()) {
  return status?.state === "installed" && status.version === parts.version && status.target === target && status.modelSha256 === parts.model?.sha256;
}

/**
 * Довести распознавание до voice-parts.json: при запуске панели и при обновлении. Уже стоит —
 * ничего; цель без сборки или владелец убрал сам — тоже ничего. Иначе installVoice (из seed,
 * если он есть, иначе из сети). → {skipped: current|unsupported|removed} | {installed: status}.
 */
export async function ensureVoice({ env = process.env, dir = runtimeDir("voice", env), parts = readParts(), target = voiceTarget(), ...rest } = {}) {
  if (!parts.engine?.targets?.[target]) return { skipped: "unsupported" };
  if (existsSync(join(dir, OFF_MARKER))) return { skipped: "removed" };
  if (voiceCurrent(voiceStatus({ dir }), parts, target)) return { skipped: "current" };
  return { installed: await installVoice({ env, dir, parts, target, ...rest }) };
}

/**
 * Для установщика (tools/build-package.mjs): скачать архив движка цели и модель в into с проверкой
 * sha256 — потом их возьмёт installVoice. → [файлы].
 */
export async function prepareSeed({ into = SEED_DIR, parts = readParts(), target = voiceTarget(), fetchImpl = fetch } = {}) {
  const engine = parts.engine?.targets?.[target];
  if (!engine) throw voiceError("unsupported", { target });
  mkdirSync(into, { recursive: true });
  const [file, sha] = engine;
  const urls = (base) => (Array.isArray(base) ? base : [base]);
  await firstOk(urls(parts.engine.base).map((b) => () => download(b + file, join(into, file), sha, { fetchImpl })));
  await firstOk(parts.model.urls.map((u) => () => download(u, join(into, parts.model.file), parts.model.sha256, { fetchImpl, size: parts.model.size })));
  return [join(into, file), join(into, parts.model.file)];
}

async function firstOk(attempts) {
  let last;
  for (const attempt of attempts) {
    try { return await attempt(); } catch (error) { last = error; }
  }
  throw voiceError("download_failed", { error: firstLine(last?.message) });
}

const firstLine = (text) => String(text ?? "").trim().split(/\r?\n/).filter(Boolean).at(-1)?.slice(0, 200) ?? "";

function findFile(root, name) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const p = join(root, entry.name);
    if (entry.isDirectory()) { const found = findFile(p, name); if (found) return found; }
    else if (entry.name === name) return p;
  }
  return null;
}

export function voiceError(code, params = {}) {
  const error = new Error(`voice.error.${code}`);
  error.key = `voice.error.${code}`;
  error.params = params;
  return error;
}

/** Убрать распознавание целиком (движок, модель, отметку). */
export function removeVoice({ env = process.env, dir = runtimeDir("voice", env) } = {}) {
  rmSync(join(dir, MARKER), { force: true });
  for (const part of ["engine", "models", "downloads"]) rmSync(join(dir, part), { recursive: true, force: true });
  // Убрал сам — значит, не нужно: при запуске и обновлении обратно не ставим (кнопка «Установить» — снова).
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, OFF_MARKER), `${JSON.stringify({ removedAt: new Date().toISOString() })}\n`);
  return voiceStatus({ dir });
}

function defaultFreeBytes(dir) {
  try { const s = statfsSync(dir); return Number(s.bavail) * Number(s.bsize); } catch { return null; }
}

/** Проба: секунда тишины (WAV пишем сами) — программа запускается, модель грузится, код 0. */
async function defaultProbe({ cli, model, libDir, platform }) {
  const wav = join(dirname(model), "probe.wav");
  const n = 16000;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVEfmt ", 8); buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(16000, 24); buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write("data", 36); buf.writeUInt32LE(n * 2, 40);
  writeFileSync(wav, buf);
  try { await run(cli, ["-m", model, "-f", wav, "-t", "2", "-nt", "-np"], { cwd: libDir, env: engineEnv(libDir, process.env, platform) }); }
  finally { rmSync(wav, { force: true }); }
}
