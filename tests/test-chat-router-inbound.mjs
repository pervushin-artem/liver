// Роутер чатов сквозным прогоном (стенд — tests/helpers/chat-router.mjs): входящие вложения —
// голосовые и кружки с расшифровкой, стикеры, GIF.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { OWNER, dm, setup, waitFor } from "./helpers/chat-router.mjs";

test("голосовое доходит текстом; не расшифровалось — доходит с причиной; одно голосовое — одна расшифровка", async () => {
  const log = join(tmpdir(), `fake-whisper-${process.pid}-${Date.now()}.log`);
  const voice = (id, extra = {}) => dm(OWNER, undefined, { text: undefined, voice: { file_id: id, duration: 3, mime_type: "audio/ogg", file_size: 100 }, ...extra });
  const t = await setup({ spec: { voicePython: process.execPath, voiceScript: fileURLToPath(new URL("./fixtures/fake-whisper.mjs", import.meta.url)) }, env: { FAKE_WHISPER_LOG: log } });
  try {
    t.api.addFile("v1", "купи хлеб");
    t.api.push(voice("v1"));
    const turn = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.text.includes("купи хлеб")), 15_000, "ход с расшифровкой");
    assert.match(turn.text, /\[голосовое сообщение — ниже расшифровка, сделанная на этом компьютере автоматически[^\]]*Файл: [^\]]+\]\nуслышано: купи хлеб \((ru|en)\)/);
    assert.match(turn.text, /attachment_kind="voice" attachment_file_id="v1"/, "файл остаётся");
    t.api.push(voice("нет-файла"));
    const failed = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.text.includes("расшифровать не вышло")), 15_000, "ход без расшифровки");
    assert.match(failed.text, /download_attachment/);
    assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 1, "расшифровка запускалась один раз");
    // Кружок: речь из него — текстом, как голосовое (у плагина и моста Codex так же).
    t.api.addFile("vn1", "это кружок");
    t.api.push(dm(OWNER, undefined, { text: undefined, video_note: { file_id: "vn1", length: 240, duration: 3, file_size: 100 } }));
    const circle = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.text.includes("это кружок")), 15_000, "ход с кружком");
    assert.match(circle.text, /\[кружок\][\s\S]*\[голосовое сообщение — ниже расшифровка[^\]]*\]\nуслышано: это кружок/);
  } finally { await t.close(); rmSync(log, { force: true }); }
});

test("расшифровки голосовых в памяти роутера — с пределом: вытесненное расшифровывается снова, недавнее — нет", async () => {
  const log = join(tmpdir(), `fake-whisper-${process.pid}-${Date.now()}-cap.log`);
  const voice = (id) => dm(OWNER, undefined, { text: undefined, voice: { file_id: id, duration: 3, mime_type: "audio/ogg", file_size: 100 } });
  const runs = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0);
  const t = await setup({ spec: { voiceTranscriptsLimit: 2, voicePython: process.execPath, voiceScript: fileURLToPath(new URL("./fixtures/fake-whisper.mjs", import.meta.url)) }, env: { FAKE_WHISPER_LOG: log } });
  try {
    const heard = async (id, text, n) => {
      t.api.push(voice(id));
      await waitFor(() => t.turns().filter((e) => e.ev === "turn" && e.text.includes(text)).length >= n, 15_000, `ход с «${text}» №${n}`);
    };
    for (const [id, text] of [["c1", "раз"], ["c2", "два"], ["c3", "три"]]) { t.api.addFile(id, text); await heard(id, text, 1); }
    assert.equal(runs(), 3);
    await heard("c1", "раз", 2);   // вытеснено двумя следующими — расшифровка снова
    assert.equal(runs(), 4, "предел держится: старейшая расшифровка ушла из памяти");
    await heard("c3", "три", 2);   // среди двух последних — из памяти
    assert.equal(runs(), 4, "недавняя расшифровка не повторяется");
  } finally { await t.close(); rmSync(log, { force: true }); }
});

test("стикер доходит всегда: превью анимированного — картинкой, без превью — пометкой", async () => {
  const t = await setup();
  try {
    t.api.addFile("thumb1", "PNGBYTES");
    t.api.push(dm(OWNER, undefined, { text: undefined, sticker: { file_id: "stk1", emoji: "😺", is_animated: true, thumbnail: { file_id: "thumb1" } } }));
    const turn = await waitFor(() => t.turns().find((e) => e.ev === "turn"), 15_000, "ход со стикером");
    assert.match(turn.text, /\[стикер 😺, анимированный\]/);
    assert.equal(turn.images, 1, "превью ушло картинкой");
    t.api.push(dm(OWNER, undefined, { text: undefined, sticker: { file_id: "stk2", emoji: "🔥", is_video: true, thumbnail: { file_id: "missing" } } }));
    const second = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.text.includes("🔥")), 15_000, "второй стикер");
    assert.equal(second.images, 0, "скачать не удалось — без картинки");
    assert.match(second.text, /\[стикер 🔥, анимированный\]/, "но пометка есть");
  } finally { await t.close(); }
});

// Живой случай 02.11.2026: на видео-стикер агент ответил «вижу только статичный кадр».
// Модель видео не принимает, поэтому ролик приходит листом кадров одной картинкой.
const hasFfmpeg = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore", windowsHide: true }); return true; } catch { return false; } })();
test("GIF и видео-стикер приходят листом кадров, а не одним превью", { skip: hasFfmpeg ? false : "нет ffmpeg" }, async () => {
  const t = await setup();
  try {
    const clip = join(t.workDir, "clip.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=d=2:s=128x128:r=10", "-pix_fmt", "yuv420p", clip], { windowsHide: true });
    t.api.addFile("gif1", readFileSync(clip));
    t.api.addFile("gifthumb", "PNGBYTES");
    t.api.push(dm(OWNER, undefined, { text: undefined, animation: { file_id: "gif1", thumbnail: { file_id: "gifthumb" } } }));
    const turn = await waitFor(() => t.turns().find((e) => e.ev === "turn"), 20_000, "ход с GIF");
    assert.match(turn.text, /\[анимация\]\n\[картинка — 9 кадров ролика/, "агенту сказано, что на картинке кадры");
    assert.equal(turn.images, 1);
    assert.match(turn.text, /image_path="[^"]*-frames\.png"/, "картинка — лист кадров, а не превью");
    assert.match(turn.text, /Сам ролик: [^\]]*gif1[^\]]* — если кадров мало/, "и путь к самому ролику — открыть, если нужна деталь");
    // Ролик не скачался — остаётся превью, как раньше.
    t.api.push(dm(OWNER, undefined, { text: undefined, animation: { file_id: "nofile", thumbnail: { file_id: "gifthumb" } }, caption: "второй" }));
    const second = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.text.includes("второй")), 20_000, "второй GIF");
    assert.equal(second.images, 1, "превью вместо кадров");
    assert.doesNotMatch(second.text, /кадров ролика/);
  } finally { await t.close(); }
});
