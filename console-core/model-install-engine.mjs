// Движок llama.cpp для установки модели (model-install.mjs): архив закреплённой сборки — через
// .part с проверкой sha256, распаковка сразу на место, проба llama-server (--version,
// --list-devices) и последней — отметка installed.json; не вышла проба Vulkan — CPU-сборка.

import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";

import { download, sha256File } from "./download.mjs";
import { writeFileAtomic } from "./fsutil.mjs";
import { parseListDevices } from "./hardware.mjs";
import { ENGINE_MARKER, engineLibraryEnv, enginesRoot, fileStamp, readEngineMarker, verifyEngine } from "./model-server/index.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке
import { hasPosixModes, quarantineClearCommand } from "./platform/files.mjs";
import { isInside } from "./platform/inside.mjs";
import { systemTar } from "./platform/programs.mjs";
import { engineDirName, gb, InstallError } from "./model-install-base.mjs";

// --- движок ---------------------------------------------------------------------------------

const exeName = (target) => (target.startsWith("win32") ? "llama-server.exe" : "llama-server");

export const run = (program, args, options = {}) => new Promise((ok, fail) => {
  execFile(program, args, { windowsHide: true, timeout: 120_000, maxBuffer: 16 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
    if (error) { error.stderr = String(stderr ?? ""); fail(error); } else ok(`${stdout}\n${stderr}`);
  });
});

/**
 * Распаковать архив в папку движка. options (четвёртый элемент записи каталога): into — подпапка,
 * strip — сколько верхних папок архива срезать. Так cudart Linux (своя верхняя папка) ложится
 * рядом с llama-server: библиотеки движок ищет в своей папке.
 */
async function extract(archive, into, platform, { into: sub = null, strip = 0 } = {}) {
  if (sub != null && (typeof sub !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(sub) || sub.includes(".."))) throw new InstallError("broken_archive");
  const dest = sub ? join(into, sub) : into;
  mkdirSync(dest, { recursive: true });
  // bsdtar Windows (System32) распаковывает и zip; на Linux и macOS сборки — tar.gz.
  const tar = systemTar({ platform: platform ?? null });
  const n = Number.isInteger(strip) && strip > 0 && strip < 4 ? strip : 0;
  await run(tar, ["-xf", archive, "-C", dest, ...(n ? [`--strip-components=${n}`] : [])]);
}

function findFile(root, name) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const p = join(root, entry.name);
    if (entry.isDirectory()) { const found = findFile(p, name); if (found) return found; } else if (entry.name === name) return p;
  }
  return null;
}

/** Все файлы движка (и ссылки внутри папки) → sha256; ссылка наружу — отказ. */
async function engineFiles(dir) {
  const files = {};
  const real = realpathSync(dir);
  const go = async (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, entry.name);
      const rel = relative(dir, p).split(sep).join(posix.sep);
      if (rel === ENGINE_MARKER) continue;
      const st = lstatSync(p);
      if (st.isDirectory()) { await go(p); continue; }
      if (st.isSymbolicLink()) {
        let target;
        try { target = realpathSync(p); } catch { throw new InstallError("broken_archive"); }
        if (!isInside(real, target)) throw new InstallError("broken_archive");
      } else if (!st.isFile()) continue;
      files[rel] = await sha256File(p);
    }
  };
  await go(dir);
  return files;
}

/** Проба по умолчанию: программа запускается в своей папке, называет сборку и устройства. */
export async function defaultProbe({ server, dir, env = process.env, backend = null, platform = process.platform }) {
  const clean = engineLibraryEnv(Object.fromEntries(Object.entries(env).filter(([name]) => !/^LLAMA_/i.test(name) && !/^LIVER_LOCAL_KEY$/i.test(name))), { platform, backend, serverPath: server });
  const version = await run(server, ["--version"], { cwd: dir, env: clean, timeout: 60_000 });
  let devices = "";
  try { devices = await run(server, ["--list-devices"], { cwd: dir, env: clean, timeout: 60_000 }); } catch (error) { devices = String(error?.stderr ?? ""); }
  return { version, devices };
}

/** Годится ли бэкенд по пробе: Vulkan и CUDA — только если движок видит хоть одно своё устройство. */
function probeAccepts(backend, devicesText) {
  const prefix = { vulkan: "Vulkan", cuda: "CUDA" }[backend];
  return !prefix || parseListDevices(devicesText).some((d) => d.id.startsWith(prefix));
}

const versionLine = (text) => String(text ?? "").split(/\r?\n/).map((l) => l.trim()).find((l) => /^version:/i.test(l)) ?? null;
export const lastLine = (text) => String(text ?? "").trim().split(/\r?\n/).filter(Boolean).at(-1)?.slice(0, 200) ?? "";

export function wrapDownload(error) {
  if (error?.code === "ABORTED") return new InstallError("cancelled");
  if (error instanceof InstallError) return error;
  if (error?.reason === "no_space") return new InstallError("no_space", { need: gb(error.need), free: gb(error.free ?? 0) });
  if (error?.reason === "disk") return new InstallError("write_failed", { error: lastLine(error.message) });
  if (/sha256 mismatch|size mismatch/.test(String(error?.message))) return new InstallError("bad_file", { file: String(error.message).split(" ").pop() });
  return new InstallError("download_failed", { error: lastLine(error?.message) });
}

export async function firstOk(urls, fn) {
  let last;
  for (const url of urls) {
    try { return await fn(url); } catch (error) { if (error?.code === "ABORTED" || ["no_space", "disk"].includes(error?.reason)) throw error; last = error; }
  }
  throw last ?? new Error("no url");
}

/**
 * Поставить движок под бэкенд: скачать архивы, распаковать на место, пробу, отметку последней.
 * Стоит целый (отметка и sha всех файлов сходятся) — ничего не качает. variant — ключ каталога,
 * если он не равен бэкенду (cuda-13, cuda-12: папка одна — b13368-cuda, в отметке variant).
 */
export async function installEngine({ env, catalog, target, backend, variant = backend, step = "engine", platform, fetchImpl, signal, progress, probe, retries, retryDelayMs }) {
  const build = catalog.engine.build;
  const dir = join(enginesRoot(env), engineDirName(build, backend));
  if (existsSync(join(dir, ENGINE_MARKER))) {
    try {
      const have = await verifyEngine(dir);
      if ((have.variant ?? have.backend) === variant) return { ...have, reused: true };
    } catch { /* битый — ставим заново */ }
  }
  const archives = catalog.engine.targets?.[target]?.[variant];
  if (!archives?.length) throw new InstallError("no_build", { target });
  rmSync(dir, { recursive: true, force: true });
  const downloads = join(enginesRoot(env), "downloads");
  try {
    return await placeEngine({ dir, downloads, archives, catalog, build, target, backend, variant, step, platform, fetchImpl, signal, progress, probe, retries, retryDelayMs, env });
  } catch (error) {
    // Обрыв, отмена, проба не прошла — недораспакованная папка (до гигабайта у CUDA) не остаётся.
    // Докачка — с .part в downloads/; целые архивы без папки ни к чему: их скачают в .part заново.
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* занято — сотрёт cleanPartialEngines */ }
    for (const [file] of archives) rmSync(join(downloads, file), { force: true });
    throw error;
  }
}

/**
 * Движок по очереди бэкендов: первый, что встал. Откат на следующий (CPU) — только когда сам
 * движок не пошёл здесь (проба), а не при обрыве сети. → {engine, fallbackFrom}
 */
export async function installEngineChain({ backends, env, catalog, ...rest }) {
  for (const [i, backend] of backends.entries()) {
    try {
      return { engine: await installEngine({ env, catalog, backend, ...rest }), fallbackFrom: i ? backends[i - 1] : null };
    } catch (error) {
      const last = i === backends.length - 1;
      if (last || !(error instanceof InstallError) || !["probe_failed", "no_device"].includes(error.code)) throw error;
      rmSync(join(enginesRoot(env), engineDirName(catalog.engine.build, backend)), { recursive: true, force: true });
    }
  }
  throw new InstallError("no_build", { target: rest.target });
}

async function placeEngine({ dir, downloads, archives, catalog, build, target, backend, variant, step, platform, fetchImpl, signal, progress, probe, retries, retryDelayMs, env }) {
  const total = archives.reduce((sum, a) => sum + Number(a[2] ?? 0), 0);
  let before = 0;
  for (const [file, sha, size, options] of archives) {
    const archive = join(downloads, file);
    try {
      await firstOk(catalog.engine.base.map((b) => b + file), (url) => download(url, archive, sha, {
        fetchImpl, signal, size, retries, retryDelayMs,
        onProgress: (done, _t, rate) => progress({ step, backend, file, done: before + done, total, ...rate }),
      }));
    } catch (error) { throw wrapDownload(error); }
    await extract(archive, dir, platform, options ?? {});
    rmSync(archive, { force: true });
    before += Number(size ?? 0);
  }
  const server = findFile(dir, exeName(target));
  if (!server) throw new InstallError("broken_archive");
  const unquarantine = quarantineClearCommand(dir, { recursive: true, platform: platform ?? null });
  if (unquarantine) { try { await run(...unquarantine); } catch { /* метки нет — и не надо */ } }
  if (hasPosixModes(platform ?? null)) { try { await run("chmod", ["+x", server]); } catch { /* права уже есть */ } }
  progress({ step: "check", backend, done: 0, total: 1 });
  let probed;
  try { probed = await probe({ server, dir, backend, platform, env }); } catch (error) {
    // Файла нет после распаковки и пробы — его забрал антивирус: так и сказать.
    if (!existsSync(server)) throw new InstallError("engine_blocked", { file: relative(dir, server) });
    throw new InstallError("probe_failed", { error: lastLine(error?.stderr || error?.message) });
  }
  // Сборка та, что в каталоге: «version: 1.2.0-dev (build 13368, commit …)».
  const built = /\bbuild (\d+)/.exec(String(probed?.version ?? ""))?.[1];
  if (built && `b${built}` !== build) throw new InstallError("probe_failed", { error: versionLine(probed.version) });
  if (!probeAccepts(backend, probed?.devices)) throw new InstallError("no_device", { backend });
  if (signal?.aborted) throw new InstallError("cancelled");
  const files = await engineFiles(dir);
  // Отметки размера и времени: перезапуск сверяет по ним, полный sha — только если файл сменился.
  const stats = Object.fromEntries(Object.keys(files).map((name) => [name, fileStamp(join(dir, name))]));
  const marker = {
    version: 1, build, backend, ...(variant !== backend ? { variant } : {}), target, installedAt: new Date().toISOString(),
    server: relative(dir, server).split(sep).join(posix.sep), files, stats,
    probe: { version: versionLine(probed?.version), devices: parseListDevices(probed?.devices).map(({ id, name, memoryMiB }) => ({ id, name, memoryMiB })) },
  };
  writeFileAtomic(join(dir, ENGINE_MARKER), `${JSON.stringify(marker, null, 2)}\n`);
  return readEngineMarker(dir);
}
