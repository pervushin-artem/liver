// Размеры и обложка ролика для sendVideo (claude-router/video-meta.mjs): без width/height
// Telegram рисует вертикальное видео квадратом (11.11.2026).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseProbe, videoMeta } from "../claude-router/video-meta.mjs";

test("parseProbe: размеры, длительность округляется, поворот телефона меняет стороны", () => {
  const out = (w, h, extra = {}) => JSON.stringify({ streams: [{ width: w, height: h, ...extra }], format: { duration: "12.6" } });
  assert.deepEqual(parseProbe(out(1080, 1920)), { width: 1080, height: 1920, duration: 13 });
  assert.deepEqual(parseProbe(out(1920, 1080, { tags: { rotate: "90" } })), { width: 1080, height: 1920, duration: 13 });
  assert.deepEqual(parseProbe(out(1920, 1080, { side_data_list: [{ rotation: -90 }] })), { width: 1080, height: 1920, duration: 13 });
  assert.deepEqual(parseProbe(out(1920, 1080, { tags: { rotate: "180" } })), { width: 1920, height: 1080, duration: 13 });
  assert.deepEqual(parseProbe("не json"), {});
  assert.deepEqual(parseProbe(JSON.stringify({ streams: [], format: { duration: "0.2" } })), { duration: 1 }, "короткий ролик — не ноль секунд");
});

let hasFfmpeg = true;
try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); execFileSync("ffprobe", ["-version"], { stdio: "ignore" }); } catch { hasFfmpeg = false; }

test("videoMeta: вертикальный ролик — 1080×1920, обложка JPEG не больше 320 px", { skip: hasFfmpeg ? false : "нет ffmpeg" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vm-test-"));
  try {
    const clip = join(dir, "v.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=1080x1920:rate=10:duration=2", "-pix_fmt", "yuv420p", clip]);
    const { meta, thumb } = await videoMeta(readFileSync(clip));
    assert.deepEqual(meta, { width: 1080, height: 1920, duration: 2 });
    assert.ok(thumb && thumb[0] === 0xff && thumb[1] === 0xd8, "обложка — JPEG");
    const thumbFile = join(dir, "t.jpg");
    writeFileSync(thumbFile, thumb);
    const dims = parseProbe(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", thumbFile], { encoding: "utf8" }));
    assert.equal(dims.height, 320, "большая сторона — 320");
    assert.ok(dims.width < dims.height, "обложка тоже вертикальная");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("videoMeta: не видео — пусто, без исключения", async () => {
  const { meta, thumb } = await videoMeta(Buffer.from("fake mp4"));
  assert.deepEqual(meta, {});
  assert.equal(thumb, null);
});
