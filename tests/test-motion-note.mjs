// Ролик для агента (console-core/motion-note.mjs) и вставка motion в плагин Telegram
// (console-core/plugin-reply-patch.mjs): лист кадров и путь к самому ролику — одинаково у
// роутера, плагина Claude и моста Codex.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { MOTION_KINDS, SPOKEN_KINDS, motionNote, prepareMotion, sheetPathFor } from "../console-core/motion-note.mjs";
import {
  MOTION_MARK, applyAccessPatch, applyAlbumPatch, applyCaptionPatch, applyFloodPatch, applyInboundPatch, applyMotionPatch,
  applyPermissionPatch, applyReplyPatch, applyVideoPatch, applyVoicePatch, pluginServerFiles,
} from "../console-core/plugin-reply-patch.mjs";

const CLI = fileURLToPath(new URL("../console-core/motion-note.mjs", import.meta.url));
const hasFfmpeg = (() => { try { for (const p of ["ffmpeg", "ffprobe"]) execFileSync(p, ["-version"], { stdio: "ignore", windowsHide: true }); return true; } catch { return false; } })();

test("пометка: кадры по порядку, путь к листу и к самому ролику; без кадров — ролик всё равно назван", () => {
  const ok = motionNote({ clip: "/in/a.mp4", sheet: "/in/a-frames.png" });
  assert.match(ok, /^\[картинка — 9 кадров ролика по порядку: слева направо, сверху вниз; файл кадров: \/in\/a-frames\.png\. Сам ролик: \/in\/a\.mp4 — /);
  assert.match(ok, /достань нужные места из файла сам/);
  assert.match(motionNote({ clip: "/in/a.mp4", sheet: null }), /^\[ролик — кадры собрать не вышло\. Сам ролик: \/in\/a\.mp4/);
  assert.equal(sheetPathFor("C:\\in\\a.mp4"), "C:\\in\\a-frames.png");
  assert.equal(sheetPathFor("inbox/v-video_note"), "inbox/v-video_note-frames.png", "без расширения — дописывается");
  assert.deepEqual(MOTION_KINDS, ["animation", "video", "video_note"]);
  assert.ok(SPOKEN_KINDS.includes("video_note") && !SPOKEN_KINDS.includes("video"), "речь расшифровывается у кружка, не у видео");
});

test("prepareMotion и командная строка: настоящий ролик — лист кадров; битый — без кадров, но с путём", { skip: hasFfmpeg ? false : "нет ffmpeg" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "motion-note-"));
  try {
    const clip = join(dir, "кружок.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=d=2:s=128x128:r=10", "-pix_fmt", "yuv420p", clip], { windowsHide: true });
    const done = await prepareMotion(clip);
    assert.equal(done.sheet, join(dir, "кружок-frames.png"));
    assert.ok(existsSync(done.sheet));
    assert.ok(done.note.includes(clip));
    const broken = join(dir, "битый.mp4");
    writeFileSync(broken, "не видео");
    const bad = await prepareMotion(broken);
    assert.equal(bad.sheet, null);
    assert.match(bad.note, /кадры собрать не вышло/);
    // Так зовёт вставка в плагин: JSON в stdout, кириллица цела.
    rmSync(done.sheet);
    const run = spawnSync(process.execPath, [CLI, clip], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const out = JSON.parse(run.stdout);
    assert.equal(out.sheet, done.sheet);
    assert.ok(existsSync(out.sheet));
    assert.ok(out.note.includes("кружок.mp4"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const SYNTHETIC = "  const imagePath = downloadImage ? await downloadImage() : undefined\n";

test("вставка motion: одна, перед картинкой, повтор ничего не меняет, CRLF сохраняется, без якоря — не трогается", () => {
  for (const source of [SYNTHETIC, SYNTHETIC.replaceAll("\n", "\r\n")]) {
    const first = applyMotionPatch(source);
    assert.equal(first.state, "patched");
    assert.match(first.text, /AGENT_CONSOLE_MOTION_SCRIPT/);
    assert.match(first.text, /\['animation', 'video', 'video_note'\]/);
    assert.match(first.text, /ctx\.message\?\.animation/, "GIF приходит обработчиком документа");
    assert.match(first.text, /sticker\?\.is_video === true/, "видео-стикер — да, обычный — нет");
    assert.match(first.text, /20 \* 1024 \* 1024/);
    assert.ok(first.text.indexOf(MOTION_MARK) < first.text.indexOf("const imagePath"), "до картинки");
    if (source.includes("\r\n")) assert.ok(!/[^\r]\n/.test(first.text), "нет одиночных \\n");
    assert.deepEqual(applyMotionPatch(first.text), { text: first.text, state: "already" });
    assert.equal(first.text.split(MOTION_MARK).length, 2);
  }
  assert.deepEqual(applyMotionPatch("нет якоря\n"), { text: "нет якоря\n", state: "no-anchor" });
  assert.deepEqual(applyMotionPatch(SYNTHETIC + SYNTHETIC).state, "no-anchor", "якорь дважды — не трогается");
  // Вместе с голосовыми: обе вставки, каждая по разу.
  const both = applyMotionPatch(applyVoicePatch(SYNTHETIC).text).text;
  assert.equal(both.split("const imagePath").length, 2);
  assert.ok(both.includes("agentConsoleVoice") && both.includes("agentConsoleMotion"));
});

test("лаунчеры передают плагину скрипт роликов", () => {
  const ps = readFileSync(new URL("../agents/claude/launch.ps1", import.meta.url), "utf8");
  assert.match(ps, /\$env:AGENT_CONSOLE_MOTION_SCRIPT = Join-Path \$repoRoot 'console-core\\motion-note\.mjs'/);
  const shared = readFileSync(new URL("../console-core/launch-claude-shared.mjs", import.meta.url), "utf8");
  assert.match(shared, /out\.AGENT_CONSOLE_MOTION_SCRIPT = join\(REPO, "console-core", "motion-note\.mjs"\)/);
});

let bun = null;
for (const candidate of ["bun", join(homedir(), ".bun", "bin", "bun.exe"), join(homedir(), ".bun", "bin", "bun")]) {
  try { execFileSync(candidate, ["--version"], { stdio: "ignore" }); bun = candidate; break; } catch { /* дальше */ }
}
const installed = process.env.PLUGIN_SERVER_TS || pluginServerFiles(homedir())[0];

test("настоящий плагин со всеми правками, включая motion, разбирается bun", { skip: !installed ? "плагин не установлен" : !bun ? "нет bun" : false }, () => {
  let text = readFileSync(installed, "utf8");
  for (const apply of [applyReplyPatch, applyCaptionPatch, applyVideoPatch, applyAlbumPatch, applyFloodPatch, applyAccessPatch, applyInboundPatch, applyVoicePatch]) text = apply(text).text;
  const motion = applyMotionPatch(text);
  assert.ok(["patched", "already"].includes(motion.state), motion.state);
  const permission = applyPermissionPatch(motion.text);
  const dir = mkdtempSync(join(tmpdir(), "plugin-motion-"));
  try {
    writeFileSync(join(dir, "server.ts"), permission.text);
    execFileSync(bun, ["build", "--no-bundle", join(dir, "server.ts")], { stdio: "ignore" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
