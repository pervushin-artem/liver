// Голосовые Telegram (Ogg/Opus) → WAV 16 кГц для whisper.cpp (codex-bridge/ogg-opus.mjs).
// Образец — синус 440 Гц, 1 с (tests/fixtures/tone-1s.opus.ogg, сделан ffmpeg, без голоса).

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { downsample, isOggOpus, oggOpusToWav, oggPackets, wavBytes } from "../codex-bridge/ogg-opus.mjs";

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "tone-1s.opus.ogg");

test("Ogg/Opus узнаётся по заголовку, пакеты разбираются", () => {
  const buf = readFileSync(fixture);
  assert.equal(isOggOpus(buf), true);
  assert.equal(isOggOpus(Buffer.from("RIFF0000WAVEfmt ")), false);
  const packets = [...oggPackets(buf)];
  assert.equal(packets[0].toString("latin1", 0, 8), "OpusHead");
  assert.equal(packets[1].toString("latin1", 0, 8), "OpusTags");
  assert.ok(packets.length > 40, "секунда звука — десятки пакетов по 20 мс");
  assert.throws(() => [...oggPackets(Buffer.concat([buf.subarray(0, 100)]))], /truncated/);
});

test("WAV: 16 кГц моно 16 бит, звук тот же (440 Гц)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-opus-"));
  try {
    const out = join(dir, "x.wav");
    const { seconds } = await oggOpusToWav(fixture, out);
    assert.ok(seconds > 0.95 && seconds < 1.05, `длительность ${seconds}`);
    const wav = readFileSync(out);
    assert.equal(wav.toString("latin1", 0, 4), "RIFF");
    assert.equal(wav.readUInt16LE(22), 1);
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.readUInt16LE(34), 16);
    const pcm = new Int16Array(wav.buffer.slice(wav.byteOffset + 44, wav.byteOffset + wav.length));
    const mid = pcm.subarray(2000, 14000); // без краёв кодека
    let crossings = 0;
    for (let i = 1; i < mid.length; i++) if ((mid[i - 1] < 0) !== (mid[i] < 0)) crossings++;
    const hz = crossings / 2 / (mid.length / 16000);
    assert.ok(Math.abs(hz - 440) < 15, `частота ${hz}`);
    assert.ok(Math.max(...mid.map(Math.abs)) > 3000, "звук не пропал");
  } finally { removeTestDir(dir); }
});

test("не Opus — понятный отказ; усреднение и WAV-заголовок", async () => {
  await assert.rejects(oggOpusToWav(join(dirname(fixture), "fake-whisper.mjs"), join(tmpdir(), "never.wav")), /not an Ogg\/Opus/);
  const pcm = downsample([new Float32Array([1, 1, 1, -1, -1, -1])], 6);
  assert.deepEqual([...pcm], [32767, -32767]);
  assert.equal(wavBytes(new Int16Array(10)).length, 64);
});
