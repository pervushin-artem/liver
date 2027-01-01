// Свои программы панели в <программа>/runtime, которые обновление ставит само (установка — это
// установлено всё, владелец 27.12.2026). Установщик кладёт их при сборке (tools/build-package.mjs);
// у поставленного раньше, чем часть появилась в установщике, её нет — её доставляет обновление (до
// перехода на новую версию, update.mjs) и запуск панели. Сейчас это ffmpeg и ffprobe: кружки,
// листы кадров, замер роликов, голос из кружков и m4a.
//
// Только у программы из установщика (есть runtime/node). Поставленную из репозитория человек
// ведёт сам — чужих программ туда не кладём. Программа окна — своя часть Liver, её доставляет каждой
// копии console-core/window-shell.mjs теми же функциями.

import { execFile } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { download, sha256File } from "./download.mjs";
import { readJsonRequired } from "./fsutil.mjs";
import { RUNTIME_DIR, ffmpegGplBuild, ffmpegShipsDlls, ffmpegSubdir } from "./platform/bundled.mjs";
import { hasPosixModes } from "./platform/files.mjs";
import { executableName, systemTar, tarReadsZip } from "./platform/programs.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
export const PACKAGE_PARTS_FILE = join(REPO, "tools", "package-parts.json");
const GPL_FILE = join(REPO, "install", "package", "licenses", "gpl-3.0.txt");

/** Таблица частей этой копии программы. */
export const packageParts = () => readJsonRequired(PACKAGE_PARTS_FILE);

/** Цель частей установщика: как у tools/build-package.mjs — система и процессор Node. */
export const partTarget = (platform = process.platform, arch = process.arch) => `${platform}-${arch}`;

/**
 * Файлы части для цели: [[адрес, sha256], …]. Обычно у цели одна пара [файл, sha256] с общим
 * base; бывает и список пар (ffmpeg на macOS — два архива), адрес https — как есть.
 */
export function partFiles(part, target = partTarget()) {
  const entry = part?.[target];
  if (!entry) return [];
  return (Array.isArray(entry[0]) ? entry : [entry]).map(([file, sha256]) => [/^https:\/\//.test(file) ? file : part.base + file, sha256]);
}

// ffmpeg и ffprobe: из архива — только они и, на Windows, их библиотеки; ffplay, документация и
// заголовки не нужны.
export const FFMPEG_FILE = /^(ffmpeg|ffprobe)(\.exe)?$|\.dll$/i;

/** Кто собрал ffmpeg цели и под какой лицензией — первая часть NOTICE-ffmpeg.txt. */
export function ffmpegNotice(platform = process.platform) {
  const mac = ffmpegGplBuild(platform);
  return [
    "FFmpeg 9.1 (https://ffmpeg.org): ffmpeg and ffprobe are shipped with Liver to process video and audio.",
    "FFmpeg 9.1 (https://ffmpeg.org): ffmpeg и ffprobe входят в Liver для обработки видео и звука.",
    "",
    mac
      ? "FFmpeg 9.1 built by martin-riedl.de (https://ffmpeg.martin-riedl.de), signed by its author. License: GNU GPL version 3 (text below)."
      : "FFmpeg n9.1-7-gb19b76de55 built by FFmpeg-Builds (https://github.com/FFmpeg-Builds/FFmpeg-Builds), LGPL variant. License: GNU LGPL version 3 (text below), which incorporates GNU GPL version 3 (text after it).",
    mac
      ? "Source code: https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz (copy: https://github.com/pervushin-artem/liver/releases/tag/runtime-ffmpeg-9.1); build scripts and library sources: https://git.martin-riedl.de/ffmpeg/build-script"
      : "Source code: https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz (copy: https://github.com/pervushin-artem/liver/releases/tag/runtime-ffmpeg-9.1), exact revision https://github.com/FFmpeg/FFmpeg/commit/b19b76de55; build scripts: https://github.com/FFmpeg-Builds/FFmpeg-Builds",
    "",
  ].join("\n");
}

/**
 * Из распакованного ffmpeg (dir) — ffmpeg и ffprobe в into (Windows — runtime/ffmpeg с библиотеками,
 * Linux и macOS — runtime/bin) и runtime/NOTICE-ffmpeg.txt: кто собрал, где исходники, текст
 * лицензии из архива (LGPL у Windows и Linux) и GPL 3 (её включает LGPL, ею выпущена сборка macOS).
 */
export function placeFfmpeg(dir, into, { runtime = RUNTIME_DIR, platform = process.platform, gpl = GPL_FILE } = {}) {
  const from = existsSync(join(dir, "bin")) ? join(dir, "bin") : dir;
  mkdirSync(into, { recursive: true });
  const names = readdirSync(from).filter((name) => FFMPEG_FILE.test(name) && (ffmpegShipsDlls(platform) || !name.endsWith(".dll")));
  for (const program of ["ffmpeg", "ffprobe"].map((name) => executableName(name, platform))) if (!names.includes(program)) throw new Error(`ffmpeg: в архиве нет ${program}`);
  for (const name of names) {
    cpSync(join(from, name), join(into, name));
    if (hasPosixModes(platform)) chmodSync(join(into, name), 0o755);
  }
  const license = [join(dir, "LICENSE.txt"), gpl].filter((path) => existsSync(path));
  writeFileSync(join(runtime, "NOTICE-ffmpeg.txt"), [ffmpegNotice(platform), ...license.map((path) => readFileSync(path, "utf8"))].join("\n\n"));
}

/** Куда ffmpeg кладёт установщик: Windows — runtime/ffmpeg, Linux и macOS — runtime/bin. */
export const ffmpegHome = (runtime = RUNTIME_DIR, platform = process.platform) => join(runtime, ffmpegSubdir(platform));

/** Программа из установщика (есть свой Node) — и в ней нет своего ffmpeg. */
export function bundledFfmpegMissing({ runtime = RUNTIME_DIR, platform = process.platform } = {}) {
  if (!existsSync(join(runtime, "node"))) return false;
  return !["ffmpeg", "ffprobe"].every((name) => existsSync(join(ffmpegHome(runtime, platform), executableName(name, platform))));
}

const run = (program, args) => new Promise((ok, fail) => {
  execFile(program, args, { windowsHide: true, timeout: 600_000, maxBuffer: 16 * 1024 * 1024 }, (error) => (error ? fail(error) : ok()));
});

/** Распаковать: .zip на Linux и macOS — unzip, остальное (и всё на Windows) — tar: он сам узнаёт gz и xz. */
export async function unpack(archive, into, platform = process.platform) {
  mkdirSync(into, { recursive: true });
  const tar = systemTar({ platform });
  if (archive.endsWith(".zip") && !tarReadsZip(platform)) await run("unzip", ["-q", "-o", archive, "-d", into]);
  else await run(tar, ["-xf", archive, "-C", into]);
}

/**
 * Файл части — в file; уже лежит тот самый — не качается. Сеть не дала — исключение с key
 * "runtime.error.download_failed": пройдёт само. Не тот файл (sha, размер) или его нет на
 * сервере (absent) — исключение без key: обновление этим не держат.
 */
export async function fetchPart(url, file, sha256, { fetchImpl = fetch } = {}) {
  if (existsSync(file) && await sha256File(file) === sha256) return file;
  try { return await download(url, file, sha256, { fetchImpl, retries: 3 }); }
  catch (error) {
    const message = String(error?.message ?? error).split(/\r?\n/)[0];
    if (/sha256 mismatch|size mismatch|HTTP 4\d\d/.test(message)) throw Object.assign(new Error(message), { absent: /HTTP 4\d\d/.test(message) });
    throw Object.assign(new Error(message), { key: "runtime.error.download_failed", params: { error: message } });
  }
}

/**
 * Доставить ffmpeg из таблицы частей (tools/package-parts.json — нынешней или версии, на которую
 * переходят). Не программа из установщика, уже стоит, нет сборки цели — {skipped}. Не скачалось —
 * бросает {key: "runtime.error.download_failed"}: это держит обновление (повторится с сетью);
 * прочее (не распаковалось, нет файлов в архиве) — {skipped: "failed", error}.
 */
export async function ensureBundledFfmpeg({
  parts = null, runtime = RUNTIME_DIR, platform = process.platform, target = partTarget(platform), fetchImpl = fetch, gpl = GPL_FILE,
} = {}) {
  if (!bundledFfmpegMissing({ runtime, platform })) return { skipped: "present" };
  const table = parts ?? packageParts();
  const files = partFiles(table.ffmpeg, target);
  if (!files.length) return { skipped: "unsupported" };
  const work = join(runtime, ".parts-ffmpeg");
  rmSync(work, { recursive: true, force: true });
  try {
    const unpacked = join(work, "unpacked");
    for (const [url, sha256] of files) {
      const archive = join(work, basename(new URL(url).pathname));
      await fetchPart(url, archive, sha256, { fetchImpl }); // не тот файл — сеть не поможет: обновление не держим
      await unpack(archive, unpacked, platform);
    }
    const inside = readdirSync(unpacked);
    const dir = inside.length === 1 && existsSync(join(unpacked, inside[0], "bin")) ? join(unpacked, inside[0]) : unpacked;
    placeFfmpeg(dir, ffmpegHome(runtime, platform), { runtime, platform, gpl });
    return { installed: ffmpegHome(runtime, platform) };
  } catch (error) {
    if (error?.key) throw error;
    return { skipped: "failed", error: String(error?.message ?? error) };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
