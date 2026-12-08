// Кадры движущегося вложения одной картинкой.
//
// Видео-стикер, GIF, кружок и видео приходят агенту только превью — одним кадром, и
// живая проверка 02.11.2026 показала ровно это: на вопрос «видишь анимацию?» агент
// честно ответил «только статичный кадр». Модель видео не смотрит, но лист из нескольких
// кадров по порядку движение передаёт. Поэтому роутер скачивает сам ролик и собирает из
// него сетку 3×3 через ffmpeg. Нет ffmpeg, битый файл, слишком большой ролик — вернётся
// null, и вызывающий останется на превью: хуже, чем было, не станет.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";

import { SAFE_INPUT_ARGS } from "../console-core/media-input.mjs";
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке

export const FRAME_COUNT = 9;
const TILE = "3x3";
// getFile в Bot API отдаёт файлы до 20 МБ; больше не скачать в принципе.
export const MAX_MOTION_BYTES = 20 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
}

/** Длительность ролика в секундах или null. */
async function durationOf(input, ffprobe) {
  try {
    const out = await run(ffprobe, ["-v", "error", ...SAFE_INPUT_ARGS, "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", input]);
    const d = Number.parseFloat(out.trim());
    return Number.isFinite(d) && d > 0 ? d : null;
  } catch { return null; }
}

/**
 * Собирает из ролика `input` картинку `output` (png): FRAME_COUNT кадров, равномерно по
 * длительности, слева направо и сверху вниз.
 * @returns {Promise<boolean>} true — картинка собрана и лежит по пути output.
 */
export async function makeFrameSheet(input, output, { ffmpeg = "ffmpeg", ffprobe = "ffprobe" } = {}) {
  const duration = await durationOf(input, ffprobe);
  // Без длительности (у части webm-стикеров её нет в контейнере) берём кадры подряд с
  // шагом 0,5 с: стикер длится до 3 секунд, так сетка всё равно покрывает движение.
  const fps = duration ? FRAME_COUNT / duration : 2;
  // Видео-стикер — VP9 с прозрачностью; встроенный декодер ffmpeg её теряет и рисует
  // чёрный фон, libvpx-vp9 сохраняет. Прозрачное кладём на белое, как в Telegram.
  const isWebm = input.toLowerCase().endsWith(".webm");
  const args = [
    "-v", "error", "-y",
    ...(isWebm ? ["-c:v", "libvpx-vp9"] : []),
    ...SAFE_INPUT_ARGS, "-i", input,
    "-filter_complex",
    // Сначала подложка (на родной частоте ролика), потом прореживание: прореживание до
    // наложения давало четыре одинаковых первых кадра — подложка задаёт время вывода.
    `[0:v]format=rgba,scale=256:256:force_original_aspect_ratio=decrease,pad=256:256:(ow-iw)/2:(oh-ih)/2:color=white@0[f];` +
      `color=white:s=256x256[bg];[bg][f]overlay=shortest=1:eof_action=endall,fps=${fps.toFixed(4)},tile=${TILE}:padding=4:color=white`,
    "-frames:v", "1",
    output,
  ];
  try {
    await run(ffmpeg, args);
    return existsSync(output);
  } catch {
    return false;
  }
}
