// Ролик для агента: лист кадров и сам файл — одинаково у роутера, плагина Claude и моста Codex.
//
// Модель видео не смотрит. Лист из 9 кадров (motion-frames.mjs) дёшев и передаёт, что
// происходит, — его агент смотрит по умолчанию. Но мелкое (надпись на фоне, лицо, момент
// между кадрами) по листу не разобрать, поэтому рядом всегда путь к самому ролику: нужно —
// агент достанет нужные места сам. Не собрались кадры — путь к ролику всё равно есть.
//
// Командная строка (её зовёт вставка в плагин Telegram, plugin-reply-patch.mjs):
//   node console-core/motion-note.mjs <ролик>  →  JSON { sheet, note }

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { FRAME_COUNT, MAX_MOTION_BYTES, makeFrameSheet } from "./motion-frames.mjs";

export { FRAME_COUNT, MAX_MOTION_BYTES };

/** Виды вложений, у которых есть сам ролик (стикер — только видео-стикер, решает вызывающий). */
export const MOTION_KINDS = ["animation", "video", "video_note"];

/** Голос в ролике расшифровывается только у кружка: у видео и GIF звук — чаще фон, а не речь. */
export const SPOKEN_KINDS = ["voice", "audio", "video_note"];

export function sheetPathFor(clip) {
  return String(clip).replace(/\.[^./\\]+$/, "") + "-frames.png";
}

/** Пометка агенту. sheet — лист кадров или null (не собрался). */
export function motionNote({ clip, sheet, frames = FRAME_COUNT }) {
  const whole = `Сам ролик: ${clip} — если кадров мало или нужна мелкая деталь (надпись, лицо, момент между кадрами), достань нужные места из файла сам, например ffmpeg.`;
  return sheet
    ? `[картинка — ${frames} кадров ролика по порядку: слева направо, сверху вниз; файл кадров: ${sheet}. ${whole}]`
    : `[ролик — кадры собрать не вышло. ${whole}]`;
}

/** Собирает лист кадров рядом с роликом. Не вышло — sheet: null; исключений нет. */
export async function prepareMotion(clip, { ffmpeg = "ffmpeg", ffprobe = "ffprobe" } = {}) {
  const target = sheetPathFor(clip);
  let ok = false;
  try { ok = await makeFrameSheet(clip, target, { ffmpeg, ffprobe }); } catch { ok = false; }
  const sheet = ok ? target : null;
  return { clip, sheet, note: motionNote({ clip, sheet }) };
}

const realPath = (path) => { try { return realpathSync.native(path); } catch { return null; } };
if (process.argv[1] && realPath(process.argv[1]) === realPath(fileURLToPath(import.meta.url))) {
  const clip = process.argv[2];
  if (!clip) { console.error("usage: node motion-note.mjs <clip>"); process.exit(2); }
  const { sheet, note } = await prepareMotion(clip);
  process.stdout.write(JSON.stringify({ sheet, note }));
}
