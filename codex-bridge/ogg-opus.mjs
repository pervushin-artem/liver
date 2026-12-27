// Голосовые Telegram (Ogg/Opus) → WAV 16 кГц моно для whisper.cpp: whisper-cli сам Opus не
// читает, а возить ffmpeg человеку незачем. Ogg разбираем сами (формат страниц простой),
// пакеты Opus декодирует opus-decoder (WASM, MIT). Всё на этом компьютере, звук никуда не уходит.

import { readFileSync, writeFileSync } from "node:fs";

export const TARGET_RATE = 16000;
const OPUS_RATE = 48000; // Opus всегда декодируется в 48 кГц

/** Пакеты Ogg по порядку (пакет может тянуться через несколько страниц). */
export function* oggPackets(buf) {
  let off = 0;
  let pending = [];
  while (off + 27 <= buf.length) {
    if (buf.toString("latin1", off, off + 4) !== "OggS") throw new Error("not an Ogg file");
    const segments = buf[off + 26];
    const table = buf.subarray(off + 27, off + 27 + segments);
    let p = off + 27 + segments;
    if (p > buf.length) throw new Error("truncated Ogg page");
    for (const len of table) {
      if (p + len > buf.length) throw new Error("truncated Ogg page");
      pending.push(buf.subarray(p, p + len));
      p += len;
      if (len < 255) { yield Buffer.concat(pending); pending = []; }
    }
    off = p;
  }
}

/** Это Ogg/Opus? (по заголовку, а не по расширению: Telegram пишет .oga). */
export function isOggOpus(buf) {
  if (buf.length < 36 || buf.toString("latin1", 0, 4) !== "OggS") return false;
  const segments = buf[26];
  return buf.toString("latin1", 27 + segments, 27 + segments + 8) === "OpusHead";
}

/** Усреднение до 16 кГц (48 000 / 16 000 = 3: ровно три отсчёта на один) и Float → Int16. */
export function downsample(channels, samples, fromRate = OPUS_RATE, toRate = TARGET_RATE) {
  const ratio = fromRate / toRate;
  const n = Math.floor(samples / ratio);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i * ratio);
    const b = Math.min(Math.floor((i + 1) * ratio), samples);
    let sum = 0;
    for (const ch of channels) for (let j = a; j < b; j++) sum += ch[j];
    const s = sum / Math.max(1, (b - a) * channels.length);
    out[i] = Math.max(-32768, Math.min(32767, Math.round(s * 32767)));
  }
  return out;
}

export function wavBytes(pcm, rate = TARGET_RATE) {
  const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0); head.writeUInt32LE(36 + data.length, 4); head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write("data", 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

/**
 * Ogg/Opus → WAV 16 кГц моно. Возвращает {seconds}. Нет пакета opus-decoder (не прошёл
 * npm ci) — исключение с понятной причиной, а не падение моста.
 */
export async function oggOpusToWav(src, dest) {
  const buf = readFileSync(src);
  if (!isOggOpus(buf)) throw new Error("not an Ogg/Opus file");
  const packets = [...oggPackets(buf)];
  const head = packets[0];
  const channels = Math.max(1, head[9]);
  const preSkip = head.readUInt16LE(10);
  let OpusDecoder;
  try { ({ OpusDecoder } = await import("opus-decoder")); }
  catch { throw new Error("opus-decoder is not installed (npm ci in codex-bridge)"); }
  const decoder = new OpusDecoder({ channels: Math.min(channels, 2), preSkip });
  await decoder.ready;
  const parts = [];
  let total = 0;
  try {
    // packets[0] — OpusHead, packets[1] — OpusTags, дальше звук.
    for (const packet of packets.slice(2)) {
      if (!packet.length) continue;
      const frame = decoder.decodeFrame(new Uint8Array(packet));
      if (frame.samplesDecoded) { parts.push(frame.channelData); total += frame.samplesDecoded; }
    }
  } finally { decoder.free(); }
  const width = parts[0]?.length ?? 1;
  const joined = Array.from({ length: width }, () => new Float32Array(total));
  let at = 0;
  for (const chans of parts) {
    for (let c = 0; c < width; c++) joined[c].set(chans[c].subarray(0, chans[0].length), at);
    at += chans[0].length;
  }
  const pcm = downsample(joined, total);
  writeFileSync(dest, wavBytes(pcm));
  return { seconds: pcm.length / TARGET_RATE };
}
