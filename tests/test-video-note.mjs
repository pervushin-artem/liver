// Кружок из ролика (console-core/video-note.mjs) и вставка videonote в плагин Telegram
// (console-core/plugin-reply-patch.mjs): одинаково у роутера, плагина Claude и моста Codex.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { SAFE_INPUT_ARGS } from "../console-core/media-input.mjs";
import { NOTE_MARK, applyCaptionPatch, applyNotePatch, applyReplyPatch, applyVideoPatch, pluginServerFiles } from "../console-core/plugin-reply-patch.mjs";
import { isNoteSource, isReadyHdr, noteArgs, videoNoteFromSnapshot } from "../console-core/video-note.mjs";

const CLI = fileURLToPath(new URL("../console-core/video-note.mjs", import.meta.url));
const hasFfmpeg = (() => { try { for (const p of ["ffmpeg", "ffprobe"]) execFileSync(p, ["-version"], { stdio: "ignore", windowsHide: true }); return true; } catch { return false; } })();
const needsFfmpeg = { skip: hasFfmpeg ? false : "нет ffmpeg", timeout: 180_000 };

async function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "note-test-"));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const clipOf = (dir, name, filter, ...args) => {
  const file = join(dir, name);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", filter, ...args, file], { windowsHide: true });
  return file;
};
const probe = (file) => JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,width,height,pix_fmt:format=duration:format_tags", "-of", "json", file], { encoding: "utf8" }));
/** Средний цвет кадра: [r, g, b]. */
const colorAt = (file) => [...execFileSync("ffmpeg", ["-v", "error", "-i", file, "-frames:v", "1", "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])];

test("что годится в кружок и защита входа ffmpeg", () => {
  for (const name of ["a.mp4", "A.MOV", "c.webm", "d.gif"]) assert.ok(isNoteSource(name), name);
  for (const name of ["a.png", "a.pdf", "", undefined]) assert.ok(!isNoteSource(name), String(name));
  assert.ok(noteArgs("in.mp4", "out.mp4").join(" ").includes(`${SAFE_INPUT_ARGS.join(" ")} -i in.mp4`));
});

test("вертикальный и горизонтальный ролик — квадрат 640×640 из центра, H.264, без метаданных", needsFfmpeg, () => withDir(async (dir) => {
  // Центр зелёный, края красные: в квадрат должен попасть только центр.
  const shapes = {
    "v.mp4": "color=red:s=360x640:r=10:d=2,drawbox=x=0:y=140:w=360:h=360:color=lime:t=fill",
    "h.mp4": "color=red:s=640x360:r=10:d=2,drawbox=x=140:y=0:w=360:h=360:color=lime:t=fill",
  };
  for (const [name, filter] of Object.entries(shapes)) {
    const clip = clipOf(dir, name, filter, "-pix_fmt", "yuv420p", "-metadata", "comment=secret-place");
    const note = await videoNoteFromSnapshot({ bytes: readFileSync(clip), fileName: name });
    assert.deepEqual([note.length, note.duration, note.fileName], [640, 2, "note.mp4"]);
    const out = join(dir, `out-${name}`);
    writeFileSync(out, note.bytes);
    const { streams, format } = probe(out);
    assert.deepEqual([streams[0].codec_name, streams[0].width, streams[0].height, streams[0].pix_fmt], ["h264", 640, 640, "yuv420p"]);
    assert.ok(!JSON.stringify(format).includes("secret-place"));
    const [r, g] = colorAt(out);
    assert.ok(g > 200 && r < 40, `${name}: центр, а не край (${r}, ${g})`);
  }
}));

test("готовый HDR-кружок: видео байт в байт, HLG и 10 бит на месте, метаданных нет", needsFfmpeg, (t) => withDir(async (dir) => {
  const hlg = { codec_name: "hevc", pix_fmt: "yuv420p10le", color_transfer: "arib-std-b67", width: 720, height: 720, sample_aspect_ratio: "1:1" };
  assert.ok(isReadyHdr(hlg) && isReadyHdr({ ...hlg, color_transfer: "smpte2084" }));
  for (const other of [{ height: 1280 }, { codec_name: "h264" }, { pix_fmt: "yuv420p" }, { color_transfer: "bt709" }, { sample_aspect_ratio: "4:3" }]) assert.ok(!isReadyHdr({ ...hlg, ...other }), JSON.stringify(other));
  assert.ok(!isReadyHdr(undefined));
  const color = "colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc:log-level=error";
  const make = (name, size, ...audio) => clipOf(dir, name, `testsrc=s=${size}:r=10:d=2`, ...audio, "-c:v", "libx265", "-pix_fmt", "yuv420p10le", "-x265-params", color,
    "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc", "-metadata", "comment=secret-place");
  let clip;
  try { clip = make("hdr.mov", "720x720", "-f", "lavfi", "-i", "sine=d=2", "-c:a", "aac"); } catch { return t.skip("в ffmpeg нет libx265"); }
  const note = await videoNoteFromSnapshot({ bytes: readFileSync(clip), fileName: "hdr.mov" });
  assert.deepEqual([note.length, note.duration], [720, 2]);
  const out = join(dir, "out.mp4");
  writeFileSync(out, note.bytes);
  const info = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,codec_tag_string,pix_fmt,color_transfer,color_primaries:format_tags", "-of", "json", out], { encoding: "utf8" }));
  const { codec_name, codec_tag_string, pix_fmt, color_transfer, color_primaries } = info.streams[0];
  assert.deepEqual([codec_name, codec_tag_string, pix_fmt, color_transfer, color_primaries], ["hevc", "hvc1", "yuv420p10le", "arib-std-b67", "bt2020"]);
  assert.equal(info.streams[1].codec_name, "aac");
  assert.ok(!JSON.stringify(info).includes("secret-place"));
  const frames = (file) => execFileSync("ffmpeg", ["-v", "error", "-i", file, "-map", "0:v:0", "-f", "framemd5", "-"], { encoding: "utf8" }).split(/\r?\n/).filter((l) => l && !l.startsWith("#")).map((l) => l.split(",").at(-1).trim());
  assert.deepEqual(frames(out), frames(clip), "кадры те же");
  const wide = make("wide.mp4", "640x360");
  const usual = await videoNoteFromSnapshot({ bytes: readFileSync(wide), fileName: "wide.mp4" });
  assert.equal(usual.length, 640, "неквадратный — обычным путём");
}));

test("длиннее минуты, не видео, список воспроизведения, нет ffmpeg — понятная ошибка", needsFfmpeg, () => withDir(async (dir) => {
  const long = clipOf(dir, "long.mp4", "color=red:s=64x64:r=2:d=75", "-pix_fmt", "yuv420p");
  const from = (bytes, programs) => videoNoteFromSnapshot({ bytes, fileName: "a.mp4" }, programs);
  await assert.rejects(from(readFileSync(long)), /до 60 секунд, а ролик длится 75/);
  await assert.rejects(from(Buffer.from("не видео")), /не читается как видео/);
  await assert.rejects(from(Buffer.from("ffconcat version 1.0\nfile 'long.mp4'\n")), /не читается как видео/);
  await assert.rejects(from(readFileSync(long), { ffprobe: "no-such-ffprobe" }), /нет ffprobe/);
  await assert.rejects(videoNoteFromSnapshot({ bytes: Buffer.from("x"), fileName: "a.png" }), /кружок делается из видео/);
  // Так зовёт вставка в плагин: причина — в JSON, кириллица цела.
  const run = spawnSync(process.execPath, [CLI, long, join(dir, "n.mp4")], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(JSON.parse(run.stdout).error, /раздели ролик на части/);
  const short = clipOf(dir, "ролик.mp4", "color=red:s=64x64:r=5:d=1", "-pix_fmt", "yuv420p");
  assert.deepEqual(JSON.parse(spawnSync(process.execPath, [CLI, short, join(dir, "n.mp4")], { encoding: "utf8" }).stdout), { ok: true, length: 640, duration: 1 });
}));

test("лаунчеры передают плагину скрипт кружков", () => {
  assert.match(readFileSync(new URL("../agents/claude/launch.ps1", import.meta.url), "utf8"), /\$env:AGENT_CONSOLE_VIDEO_NOTE_SCRIPT = Join-Path \$repoRoot 'console-core\\video-note\.mjs'/);
  assert.match(readFileSync(new URL("../console-core/launch-claude-shared.mjs", import.meta.url), "utf8"), /out\.AGENT_CONSOLE_VIDEO_NOTE_SCRIPT = join\(REPO, "console-core", "video-note\.mjs"\)/);
});

let bun = null;
for (const candidate of ["bun", join(homedir(), ".bun", "bin", "bun.exe"), join(homedir(), ".bun", "bin", "bun")]) {
  try { execFileSync(candidate, ["--version"], { stdio: "ignore" }); bun = candidate; break; } catch { /* дальше */ }
}
const installed = process.env.PLUGIN_SERVER_TS || pluginServerFiles(homedir())[0];

test("настоящий плагин: вставка одна, повтор ничего не меняет, CRLF цел, без якоря не трогается, bun разбирает", { skip: !installed ? "плагин не установлен" : false }, () => withDir((dir) => {
  const base = [applyReplyPatch, applyCaptionPatch, applyVideoPatch].reduce((text, apply) => apply(text).text, readFileSync(installed, "utf8"));
  const { text, state } = applyNotePatch(base);
  assert.ok(["patched", "updated", "already"].includes(state), state);
  assert.equal(text.split("even if the reply tool description you see does not list").length, 2, "сказано и в указаниях: описание в продолженном разговоре старое");
  assert.doesNotMatch(text, /videonote v1/);
  assert.equal(text.split(NOTE_MARK).length, 2);
  assert.match(text, /enum: \['video', 'file', 'both', 'note'\]/);
  assert.match(text, /sendVideoNote\(chat_id/);
  assert.ok(text.indexOf("video=note: there is no video") < text.indexOf("sendMessage(chat_id, chunks[i]"), "кружок собран до первого сообщения");
  assert.deepEqual(applyNotePatch(text), { text, state: "already" });
  if (state === "patched") {
    const lf = base.replace(/\r+\n/g, "\n");
    assert.equal(applyNotePatch(lf.replaceAll("\n", "\r\n")).text, applyNotePatch(lf).text.replaceAll("\n", "\r\n"));
    const broken = base.replace("i < (captionFirst ? 0", "i < (other ? 0");
    assert.deepEqual(applyNotePatch(broken), { text: broken, state: "no-anchor" });
  }
  if (!bun) return;
  writeFileSync(join(dir, "server.ts"), text);
  execFileSync(bun, ["build", "--no-bundle", join(dir, "server.ts")], { stdio: "ignore" });
}));

test("канал чатов говорит о кружке и в указаниях сервера", () => {
  const source = readFileSync(new URL("../claude-router/chat-mcp.mjs", import.meta.url), "utf8");
  assert.ok(/instructions: INSTRUCTIONS/.test(source) && /const INSTRUCTIONS = .*video: "note"/.test(source));
});
