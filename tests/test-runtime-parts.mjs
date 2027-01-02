// Свои программы установщика, которые доставляет обновление и запуск (console-core/runtime-parts.mjs):
// только у программы из установщика, только если нет, по sha256, не скачалось — ключ для обновления.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { bundledFfmpegMissing, ensureBundledFfmpeg, ffmpegHome, partFiles } from "../console-core/runtime-parts.mjs";
import { createVoice } from "../web-panel/server-voice.mjs";

const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const tarBin = process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
const exe = process.platform === "win32" ? ".exe" : "";

function world() {
  const root = mkdtempSync(join(tmpdir(), "ac-rtparts-"));
  const runtime = join(root, "app", "runtime");
  mkdirSync(join(runtime, "node"), { recursive: true });
  const src = join(root, "src", "ffmpeg-n9.1-test", "bin");
  mkdirSync(src, { recursive: true });
  for (const name of ["ffmpeg", "ffprobe", "ffplay"]) writeFileSync(join(src, `${name}${exe}`), `fake ${name}`);
  writeFileSync(join(root, "src", "ffmpeg-n9.1-test", "LICENSE.txt"), "LGPL text");
  const archive = join(root, "ff.tar.gz");
  execFileSync(tarBin, ["-czf", archive, "-C", join(root, "src"), "ffmpeg-n9.1-test"], { windowsHide: true });
  const body = readFileSync(archive);
  const target = `${process.platform}-${process.arch}`;
  const parts = { ffmpeg: { base: "https://example.test/", [target]: ["ff.tar.gz", sha(body)] } };
  const calls = [];
  const fetchImpl = async (url) => { calls.push(url); return url.endsWith("ff.tar.gz") ? new Response(body, { status: 200, headers: { "content-length": String(body.length) } }) : new Response("no", { status: 404 }); };
  const gpl = join(root, "gpl.txt");
  writeFileSync(gpl, "GPL text");
  return { root, runtime, parts, target, fetchImpl, calls, gpl, cleanup: () => removeTestDir(root) };
}

test("ffmpeg: нет в программе из установщика — ставится по таблице; только ffmpeg и ffprobe; NOTICE с лицензиями", async () => {
  const w = world();
  try {
    assert.equal(bundledFfmpegMissing({ runtime: w.runtime }), true);
    const result = await ensureBundledFfmpeg({ parts: w.parts, runtime: w.runtime, fetchImpl: w.fetchImpl, gpl: w.gpl });
    assert.equal(result.installed, ffmpegHome(w.runtime));
    assert.ok(existsSync(join(ffmpegHome(w.runtime), `ffmpeg${exe}`)) && existsSync(join(ffmpegHome(w.runtime), `ffprobe${exe}`)));
    assert.ok(!existsSync(join(ffmpegHome(w.runtime), `ffplay${exe}`)), "лишнее не кладётся");
    const notice = readFileSync(join(w.runtime, "NOTICE-ffmpeg.txt"), "utf8");
    assert.match(notice, /LGPL text/);
    assert.match(notice, /GPL text/);
    assert.ok(!existsSync(join(w.runtime, ".parts-ffmpeg")), "временное убрано");
    assert.deepEqual(await ensureBundledFfmpeg({ parts: w.parts, runtime: w.runtime, fetchImpl: w.fetchImpl }), { skipped: "present" });
    assert.equal(w.calls.length, 1, "стоит — в сеть не ходит");
  } finally { w.cleanup(); }
});

test("ffmpeg: программа не из установщика — не трогаем; нет сборки цели — пропуск; не скачалось — ключ для обновления", async () => {
  const w = world();
  try {
    rmSync(join(w.runtime, "node"), { recursive: true });
    assert.equal(bundledFfmpegMissing({ runtime: w.runtime }), false);
    assert.deepEqual(await ensureBundledFfmpeg({ parts: w.parts, runtime: w.runtime, fetchImpl: w.fetchImpl }), { skipped: "present" });
    mkdirSync(join(w.runtime, "node"));
    assert.deepEqual(await ensureBundledFfmpeg({ parts: { ffmpeg: {} }, runtime: w.runtime, fetchImpl: w.fetchImpl }), { skipped: "unsupported" });
    const offline = async () => { throw new TypeError("fetch failed"); };
    await assert.rejects(ensureBundledFfmpeg({ parts: w.parts, runtime: w.runtime, fetchImpl: offline }), (e) => e.key === "runtime.error.download_failed");
    assert.ok(!existsSync(join(w.runtime, ".parts-ffmpeg")));
    const wrong = { ffmpeg: { base: "https://example.test/", [w.target]: ["ff.tar.gz", "0".repeat(64)] } };
    const bad = await ensureBundledFfmpeg({ parts: wrong, runtime: w.runtime, fetchImpl: w.fetchImpl });
    assert.equal(bad.skipped, "failed", "чужой sha — не ставится и обновление не держит: сеть не поможет");
    assert.match(bad.error, /sha256/);
    assert.equal(bundledFfmpegMissing({ runtime: w.runtime }), true);
  } finally { w.cleanup(); }
});

test("запуск панели: ffmpeg не встал — причина в журнал и повтор, дальше реже; встал — тихо", async () => {
  const log = [];
  const later = [];
  const answers = [async () => ({ skipped: "failed", error: "ENOSPC" }), async () => { throw new Error("offline"); }, async () => ({ skipped: "present" })];
  const panel = createVoice({ env: {}, tr: (key) => key, failed: (where, text) => log.push([where, text]) },
    { voice: {}, updating: () => false, ffmpeg: () => answers.shift()(), later: (fn, ms) => { later.push([fn, ms]); } });
  await panel.startFfmpegEnsure();
  await later[0][0]();
  await later[1][0]();
  assert.deepEqual(log, [["ffmpeg", "ENOSPC"], ["ffmpeg", "offline"]]);
  assert.deepEqual(later.map(([, ms]) => ms), [3600_000, 7200_000]);
});

test("файлы части: одна пара с общим base или список пар с полными адресами", () => {
  assert.deepEqual(partFiles({ base: "https://b/", "linux-x64": ["a.tar.xz", "s"] }, "linux-x64"), [["https://b/a.tar.xz", "s"]]);
  assert.deepEqual(partFiles({ base: "https://b/", "darwin-arm64": [["https://m/ffmpeg.zip", "1"], ["https://m/ffprobe.zip", "2"]] }, "darwin-arm64"), [["https://m/ffmpeg.zip", "1"], ["https://m/ffprobe.zip", "2"]]);
  assert.deepEqual(partFiles({}, "linux-x64"), []);
});

// Поставленные раньше получают при обновлении только то, что умеет доставить prepareParts
// (console-core/update.mjs): ffmpeg, программу окна с движком страниц и голос. Остальные программы установщика стоят с первого
// пакета и не менялись. Сменили версию или добавили часть — эта проверка падает, пока
// обновление не научится её доставлять (иначе у старых установок её не будет).
test("таблица установщика: каждая часть доставляется обновлением или не менялась с первого пакета", () => {
  const table = JSON.parse(readFileSync(new URL("../tools/package-parts.json", import.meta.url), "utf8"));
  const delivered = new Set(["ffmpeg", "shell", "webview2"]);
  const pinned = { node: "22.23.1", git: "2.56.1", bun: "1.4.5", tmux: "3.8a", cliclick: "5.1" };
  const update = readFileSync(new URL("../console-core/update.mjs", import.meta.url), "utf8");
  assert.match(update, /if \(table\?\.ffmpeg\)/, "обновление доставляет ffmpeg");
  assert.match(update, /if \(table\?\.shell && !readHeadless\(env\)\)/, "обновление доставляет программу окна (движок — console-core/window-shell.mjs); серверу без экрана она не нужна");
  for (const [name, part] of Object.entries(table)) {
    if (delivered.has(name)) continue;
    assert.equal(part.version, pinned[name], `${name}: новая версия или новая часть — научите prepareParts доставлять её поставленным раньше`);
  }
});
