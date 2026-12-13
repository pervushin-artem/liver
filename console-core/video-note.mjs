// Кружок из любого ролика — одинаково у роутера, плагина Claude и моста Codex.
//
// sendVideoNote берёт квадратный MP4 до минуты; неквадратный Telegram молча показывает
// обычным видео. Поэтому ролик обрезается по центру до квадрата, ужимается до 640×640
// (предел кружка) и перекодируется в H.264/AAC. Метаданные (место съёмки, телефон)
// не переносятся. Длиннее минуты — ошибка, а не тихая обрезка: какой кусок нужен,
// решает агент с человеком.
//
// Готовый квадратный HDR (HEVC 10 бит, HLG или PQ) картинку не меняет: H.264 8 бит его цвета
// потерял бы. Такой ролик только перекладывается в чистый MP4 (hdrNoteArgs).
//
// Командная строка (её зовёт вставка в плагин Telegram, plugin-reply-patch.mjs):
//   node console-core/video-note.mjs <ролик> <кружок.mp4>  →  JSON { ok, length, duration } | { ok: false, error }

import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { SAFE_INPUT_ARGS } from "./media-input.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке

export const NOTE_EXTS = [".mp4", ".m4v", ".mov", ".webm", ".mkv", ".gif"];
export const NOTE_MAX_SECONDS = 60;
export const NOTE_SIDE = 640;
// Запас на округление: «ровно минута» из телефона бывает 60,3 с — хвост отрезает -t.
const TOLERANCE_SECONDS = 1;
// libx264 есть не в каждой сборке (Fedora): дальше — кодировщики систем.
const ENCODERS = [
  ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23"],
  ["-c:v", "h264_videotoolbox"],
  ["-c:v", "h264_mf"],
  ["-c:v", "libopenh264"],
];

export function isNoteSource(fileName) {
  return NOTE_EXTS.includes(extname(String(fileName ?? "")).toLowerCase());
}

function run(cmd, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stderr: String(stderr ?? "") })); else resolve(String(stdout));
    });
  });
}

const noProgram = (name) => new Error(`кружок не собрать: на компьютере нет ${name} (нужен ffmpeg)`);

/** Аргументы ffmpeg: центральный квадрат, 640×640, до минуты, без метаданных. */
export function noteArgs(input, output, encoder = ENCODERS[0]) {
  return ["-v", "error", "-y", ...SAFE_INPUT_ARGS, "-i", input,
    "-map", "0:v:0", "-map", "0:a:0?", "-map_metadata", "-1", "-t", String(NOTE_MAX_SECONDS),
    "-vf", `scale=w='trunc(iw*if(sar,sar,1)/2)*2':h=ih,setsar=1,crop='min(iw,ih)':'min(iw,ih)',scale=${NOTE_SIDE}:${NOTE_SIDE},setsar=1,fps=30`,
    ...encoder, "-maxrate", "1200k", "-bufsize", "2400k", ...(encoder[1] === "libx264" ? [] : ["-b:v", "1000k"]), "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "96k", "-ac", "2", "-movflags", "+faststart", "-f", "mp4", output];
}

const HDR_TRANSFERS = ["arib-std-b67", "smpte2084"]; // HLG и PQ

/** Квадратный HEVC 10 бит HDR: уже готовый кружок. stream — как его описывает ffprobe. */
export function isReadyHdr(stream) {
  return stream?.codec_name === "hevc" && /^yuv420p10/.test(stream.pix_fmt ?? "") && HDR_TRANSFERS.includes(stream.color_transfer)
    && stream.width > 0 && stream.width === stream.height && ["1:1", "0:1", undefined].includes(stream.sample_aspect_ratio);
}

/** Видео байт в байт; hvc1 — метка, без которой HEVC в MP4 не играет Apple. Звук AAC — тоже как есть. */
export function hdrNoteArgs(input, output, { audio = "" } = {}) {
  return ["-v", "error", "-y", ...SAFE_INPUT_ARGS, "-i", input,
    "-map", "0:v:0", "-map", "0:a:0?", "-map_metadata", "-1", "-t", String(NOTE_MAX_SECONDS),
    "-c:v", "copy", "-tag:v", "hvc1", ...(audio === "aac" ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", "96k", "-ac", "2"]),
    "-movflags", "+faststart", "-f", "mp4", output];
}

/** Ролик input → кружок output. Не вышло — исключение с понятной агенту причиной. */
export async function makeVideoNote(input, output, { ffmpeg = "ffmpeg", ffprobe = "ffprobe" } = {}) {
  const measure = async (file) => {
    const out = await run(ffprobe, ["-v", "error", ...SAFE_INPUT_ARGS, "-show_entries", "stream=codec_type,codec_name,pix_fmt,color_transfer,width,height,sample_aspect_ratio:format=duration", "-of", "json", file], 30_000);
    const data = JSON.parse(out);
    const first = (type) => data.streams?.find((s) => s.codec_type === type);
    return { video: first("video"), audio: first("audio")?.codec_name, seconds: Number(data.format?.duration) };
  };
  let source;
  try { source = await measure(input); } catch (err) {
    if (err?.code === "ENOENT") throw noProgram("ffprobe");
    throw new Error("кружок не собрать: файл не читается как видео");
  }
  if (!source.video) throw new Error("кружок не собрать: в файле нет видео");
  if (source.seconds > NOTE_MAX_SECONDS + TOLERANCE_SECONDS) {
    throw new Error(`кружок в Telegram — до ${NOTE_MAX_SECONDS} секунд, а ролик длится ${Math.round(source.seconds)}: вырежи нужный кусок или раздели ролик на части и отправь каждую кружком`);
  }
  let failure = "";
  // HDR не перекодируется и при сбое: кружок в других цветах выглядел бы как удавшийся.
  const ready = isReadyHdr(source.video);
  const attempts = ready ? [hdrNoteArgs(input, output, source)] : ENCODERS.map((encoder) => noteArgs(input, output, encoder));
  for (const args of attempts) {
    try {
      await run(ffmpeg, args, 180_000);
      const { seconds } = await measure(output);
      return { length: ready ? source.video.width : NOTE_SIDE, duration: Math.min(NOTE_MAX_SECONDS, Math.max(1, Math.round(seconds) || 1)) };
    } catch (err) {
      if (err?.code === "ENOENT") throw noProgram("ffmpeg");
      if (err?.killed) throw new Error("кружок не собрать: ffmpeg не уложился в три минуты");
      // Первая причина важнее: у следующих кодировщиков она чаще «такого нет».
      failure ||= String(err.stderr || err.message).trim().slice(0, 300);
    }
  }
  throw new Error(`кружок не собрать: ${failure}`);
}

/** То же из снимка файла { bytes, fileName } → { bytes, fileName, length, duration }. */
export async function videoNoteFromSnapshot(snapshot, programs = {}) {
  if (!isNoteSource(snapshot?.fileName)) throw new Error(`кружок делается из видео (${NOTE_EXTS.join(", ")}), а это ${snapshot?.fileName}`);
  const dir = mkdtempSync(join(tmpdir(), "tg-note-"));
  try {
    const input = join(dir, `in${extname(snapshot.fileName).toLowerCase()}`);
    const output = join(dir, "note.mp4");
    writeFileSync(input, snapshot.bytes);
    const meta = await makeVideoNote(input, output, programs);
    return { bytes: readFileSync(output), fileName: "note.mp4", ...meta };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const realPath = (path) => { try { return realpathSync.native(path); } catch { return null; } };
if (process.argv[1] && realPath(process.argv[1]) === realPath(fileURLToPath(import.meta.url))) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output) { console.error("usage: node video-note.mjs <clip> <note.mp4>"); process.exit(2); }
  try { process.stdout.write(JSON.stringify({ ok: true, ...(await makeVideoNote(input, output)) })); } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, error: err.message }));
  }
}
