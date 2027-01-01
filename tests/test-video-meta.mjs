// Размеры и обложка ролика для sendVideo (claude-router/video-meta.mjs): без width/height
// Telegram рисует вертикальное видео квадратом (11.11.2026).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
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
try { execFileSync("ffmpeg", ["-version"], { windowsHide: true, stdio: "ignore" }); execFileSync("ffprobe", ["-version"], { windowsHide: true, stdio: "ignore" }); } catch { hasFfmpeg = false; }

test("videoMeta: вертикальный ролик — 1080×1920, обложка JPEG не больше 320 px", { skip: hasFfmpeg ? false : "нет ffmpeg" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vm-test-"));
  try {
    const clip = join(dir, "v.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=1080x1920:rate=10:duration=2", "-pix_fmt", "yuv420p", clip], { windowsHide: true });
    const { meta, thumb } = await videoMeta(readFileSync(clip));
    assert.deepEqual(meta, { width: 1080, height: 1920, duration: 2 });
    assert.ok(thumb && thumb[0] === 0xff && thumb[1] === 0xd8, "обложка — JPEG");
    const thumbFile = join(dir, "t.jpg");
    writeFileSync(thumbFile, thumb);
    const dims = parseProbe(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", thumbFile], { windowsHide: true, encoding: "utf8" }));
    assert.equal(dims.height, 320, "большая сторона — 320");
    assert.ok(dims.width < dims.height, "обложка тоже вертикальная");
  } finally { removeTestDir(dir); }
});

test("videoMeta: не видео — пусто, без исключения", async () => {
  const { meta, thumb } = await videoMeta(Buffer.from("fake mp4"));
  assert.deepEqual(meta, {});
  assert.equal(thumb, null);
});

// Квадрат 0:00 (16.12.2026): Telegram иногда принимал ролик без размеров. Замер без размеров
// повторяется, принятый без размеров ролик удаляется и уходит заново, один раз.
import { sendVideoChecked, videoLooksBroken } from "../claude-router/video-meta.mjs";

test("videoLooksBroken: квадрат 0:00 — нет длительности или размеров; не видео — не трогаем", () => {
  assert.equal(videoLooksBroken({ video: { duration: 12, width: 1080, height: 1920 } }), false);
  assert.equal(videoLooksBroken({ video: { duration: 0, width: 1080, height: 1920 } }), true);
  assert.equal(videoLooksBroken({ video: { duration: 12 } }), true);
  assert.equal(videoLooksBroken({ document: {} }), false, "ушло документом — это не квадрат");
  assert.equal(videoLooksBroken(null), false);
});

test("sendVideoChecked: замер без размеров — ещё раз; квадрат — удалить и отправить заново, один раз", async () => {
  const run = async (measures, replies) => {
    const calls = [];
    const msg = await sendVideoChecked({
      measure: async () => { calls.push("measure"); return { meta: measures.shift() ?? {}, thumb: null }; },
      send: async ({ meta }) => { calls.push(`send:${meta.width ?? "-"}`); return replies.shift(); },
      remove: async (id) => { calls.push(`remove:${id}`); },
      log: (line) => calls.push(`log`),
    });
    return { msg, calls };
  };
  const good = (id) => ({ message_id: id, video: { duration: 5, width: 720, height: 1280 } });
  const square = (id) => ({ message_id: id, video: { duration: 0, width: 0, height: 0 } });

  let r = await run([{ width: 720, height: 1280, duration: 5 }], [good(1)]);
  assert.deepEqual(r.calls, ["measure", "send:720"], "всё хорошо — один замер, одна отправка");
  assert.equal(r.msg.message_id, 1);

  r = await run([{}, { width: 720, height: 1280, duration: 5 }], [good(2)]);
  assert.deepEqual(r.calls, ["measure", "log", "measure", "send:720"], "замер не удался — повтор до отправки");

  r = await run([{ width: 720 }, { width: 720 }], [square(3), good(4)]);
  assert.deepEqual(r.calls, ["measure", "send:720", "log", "remove:3", "measure", "send:720"]);
  assert.equal(r.msg.message_id, 4, "человеку остаётся нормальный ролик");

  r = await run([{ width: 1 }, { width: 1 }], [square(5), square(6), good(7)]);
  assert.equal(r.msg.message_id, 6, "повтор только один: второй квадрат остаётся, в журнале — причина");
  assert.equal(r.calls.filter((c) => c.startsWith("send")).length, 2);
});

test("sendVideoChecked: первый не удалился, второй не ушёл — ошибка с номером первого и без кода Telegram; удалился — ошибка как есть", async () => {
  const refused = Object.assign(new Error("Bad Request"), { telegramHttpStatus: 400 });
  const run = (remove) => {
    let n = 0;
    return sendVideoChecked({
      measure: async () => ({ meta: { width: 1 }, thumb: null }), remove, log: () => {},
      send: async () => { if (n++) throw refused; return { message_id: 3, video: { duration: 0 } }; },
    }).catch((error) => error);
  };
  const left = await run(async () => { throw new Error("обрыв"); });
  assert.deepEqual([left.sentIds, left.telegramHttpStatus, left.message, left.cause], [[3], undefined, "Bad Request", refused]);
  assert.equal(await run(async () => {}), refused);
});

test("sendVideoChecked: сбой самого замера — ролик уходит без размеров, а не ошибкой", async () => {
  const sent = [];
  const msg = await sendVideoChecked({
    measure: async () => { throw new Error("нет места"); },
    send: async (media) => { sent.push(media); return { message_id: 1, video: { duration: 5, width: 720, height: 1280 } }; },
    remove: async () => {}, log: () => {},
  });
  assert.equal(msg.message_id, 1);
  assert.deepEqual(sent, [{ meta: {}, thumb: null }]);
});
