// Размеры, длительность и обложка ролика для sendVideo.
//
// Без width/height Telegram сам размеры не определяет и рисует вертикальное видео
// 1080×1920 квадратом (монтажёр «Тестовки», 11.11.2026). Поэтому перед отправкой
// ролик меряется ffprobe, а обложка — один кадр ffmpeg не больше 320 px по большей
// стороне (предел Bot API для thumbnail). Нет ffmpeg, битый файл — вернётся то, что
// удалось узнать, и видео уйдёт как раньше: хуже не станет.
//
// Та же логика вставлена в server.ts Telegram-плагина (console-core/plugin-reply-patch.mjs,
// video v4): плагин живёт в другом процессе и импортировать отсюда не может.

import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SAFE_INPUT_ARGS } from "../console-core/media-input.mjs";
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке
import { leftInChat } from "../console-core/telegram-delivery.mjs";

const TIMEOUT_MS = 30_000;

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
}

export const PROBE_ARGS = ["-v", "error", ...SAFE_INPUT_ARGS, "-select_streams", "v:0", "-show_entries", "stream=width,height:stream_tags=rotate:stream_side_data=rotation:format=duration", "-of", "json"];

/**
 * Вывод ffprobe -of json → { width, height, duration } (что удалось узнать). Поворот из
 * метаданных телефона (90/270) меняет стороны местами: Telegram показывает видео так,
 * как его видит зритель, а ffprobe отдаёт размеры кадра до поворота.
 */
export function parseProbe(json) {
  let data;
  try { data = typeof json === "string" ? JSON.parse(json) : json; } catch { return {}; }
  const stream = data?.streams?.[0] ?? {};
  let width = Number(stream.width);
  let height = Number(stream.height);
  const sideRotation = (stream.side_data_list ?? []).find((d) => d?.rotation !== undefined)?.rotation;
  const rotation = Math.abs(Number(stream.tags?.rotate ?? sideRotation ?? 0)) % 180;
  if (rotation === 90) [width, height] = [height, width];
  const out = {};
  if (width > 0 && height > 0) Object.assign(out, { width: Math.round(width), height: Math.round(height) });
  const duration = Number(data?.format?.duration);
  if (duration > 0) out.duration = Math.max(1, Math.round(duration));
  return out;
}

/** Аргументы ffmpeg для обложки: кадр на секунде `at`, вписан в 320×320 с сохранением пропорций. */
export function thumbArgs(input, output, at) {
  return ["-v", "error", "-y", ...(at > 0 ? ["-ss", String(at)] : []), ...SAFE_INPUT_ARGS, "-i", input, "-frames:v", "1",
    "-vf", "scale=320:320:force_original_aspect_ratio=decrease", "-q:v", "4", output];
}

/**
 * Снимок ролика (bytes) → { meta: { width, height, duration }, thumb: Buffer | null }.
 * Снимок, а не путь: роутер шлёт неизменяемую копию файла, мерить надо её же.
 */
export async function videoMeta(bytes, { ffprobe = "ffprobe", ffmpeg = "ffmpeg" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tg-video-"));
  try {
    const input = join(dir, "in.mp4");
    writeFileSync(input, bytes);
    let meta = {};
    // Нет ffprobe или битый файл — видео уйдёт без размеров; причина — в журнал роутера.
    try { meta = parseProbe(await run(ffprobe, [...PROBE_ARGS, input])); } catch (error) { console.error(`[video] ffprobe failed: ${String(error?.message ?? error).slice(0, 300)}`); }
    let thumb = null;
    const output = join(dir, "thumb.jpg");
    // Секунда 1 — обычно уже не чёрный первый кадр; ролик короче — берём начало.
    for (const at of meta.duration > 1 ? [1, 0] : [0]) {
      try { await run(ffmpeg, thumbArgs(input, output, at)); thumb = readFileSync(output); break; } catch { /* следующая попытка */ }
    }
    return { meta, thumb: thumb && thumb.length ? thumb : null };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Telegram принял ролик без размеров или длительности: в чате он выглядит квадратом 0:00.
 * Так бывает, когда замер перед отправкой не удался и Telegram не прочитал файл сам.
 */
export function videoLooksBroken(message) {
  const v = message?.video;
  return Boolean(v) && !(Number(v.duration) > 0 && Number(v.width) > 0 && Number(v.height) > 0);
}

/**
 * Ролик плеером в чате — так, чтобы человек не получил квадрат 0:00. Замер не дал размеров —
 * ещё одна попытка; Telegram всё равно принял ролик без размеров — сообщение удаляется и
 * ролик уходит заново, один раз. Причина — в журнал.
 * Первый не удалился, а второй не ушёл — ошибка с номером оставшегося (leftInChat).
 * measure() → { meta, thumb }; send({ meta, thumb }) → сообщение Telegram; remove(id).
 * Та же логика вставлена в server.ts Telegram-плагина (console-core/plugin-reply-patch.mjs, video v6).
 */
export async function sendVideoChecked({ measure, send, remove, log = (line) => console.error(line) }) {
  // Сбой самого замера (нет места во временной папке) — ролик уходит без размеров, а не ошибкой.
  const measured = async () => {
    try { return await measure(); } catch (error) {
      log(`[video] замер не удался: ${String(error?.message ?? error).slice(0, 300)}`);
      return { meta: {}, thumb: null };
    }
  };
  const attempt = async () => {
    let media = await measured();
    if (!media.meta?.width) {
      log("[video] замер не дал размеров ролика, повторяю");
      media = await measured();
    }
    return send(media);
  };
  const first = await attempt();
  if (!videoLooksBroken(first)) return first;
  log(`[video] Telegram принял ролик без размеров (${JSON.stringify(first.video)}), удаляю и отправляю заново`);
  let left = false;
  try { await remove(first.message_id); } catch (error) {
    left = true;
    log(`[video] не удалил ролик без размеров: ${String(error?.message ?? error).slice(0, 300)}`);
  }
  let second;
  try { second = await attempt(); } catch (error) { throw left ? leftInChat(error, [first.message_id]) : error; }
  if (videoLooksBroken(second)) log("[video] и повторный ролик Telegram принял без размеров");
  return second;
}
