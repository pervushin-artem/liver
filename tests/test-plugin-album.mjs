// Альбом в Telegram-плагине (14.11.2026): картинки подряд — одним сообщением.
// Проверка исполнением: настоящий цикл отправки из установленного server.ts после
// всех правок панели гоняется в bun с подставным bot.api.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  ALBUM_MARK, applyAlbumPatch, applyCaptionPatch, applyReplyPatch, applyVideoPatch, pluginServerFiles,
} from "../console-core/plugin-reply-patch.mjs";

const installed = pluginServerFiles(homedir())[0];
const hasPlugin = Boolean(installed && existsSync(installed));
let bun = null;
for (const candidate of ["bun", join(homedir(), ".bun", "bin", "bun.exe"), join(homedir(), ".bun", "bin", "bun")]) {
  try { execFileSync(candidate, ["--version"], { stdio: "ignore" }); bun = candidate; break; } catch { /* дальше */ }
}

/** Плагин после всех правок панели (с нуля или поверх уже применённых). */
function patchedSource() {
  const src = readFileSync(installed, "utf8");
  const text = applyAlbumPatch(applyVideoPatch(applyCaptionPatch(applyReplyPatch(src).text).text).text);
  assert.ok(["patched", "already"].includes(text.state), text.state);
  return text.text.replaceAll("\r\n", "\n");
}

test("альбом: якоря в установленном плагине находятся, правка одна", { skip: hasPlugin ? false : "плагин не установлен" }, () => {
  const out = patchedSource();
  assert.equal((out.match(new RegExp(ALBUM_MARK, "g")) ?? []).length, 1);
  assert.ok(out.includes("bot.api.sendMediaGroup("));
  assert.ok(out.includes("Several pictures in files go as one album message"), "модель знает про альбом");
  assert.equal(applyAlbumPatch(out).state, "already");
  assert.equal(applyAlbumPatch("const x = 1\n").state, "no-anchor", "чужой файл не трогается");
});

function runLoop(source, args, mode = "ok") {
  const start = source.indexOf("        const chunks = chunk(text, limit, mode)");
  const end = source.indexOf("        const result =", start);
  assert.ok(start > 0 && end > start, "цикл отправки найден");
  const harness = `
import { extname } from 'path'
class GrammyError extends Error {}
class InputFile { p: string; constructor(p: string) { this.p = p } }
const PHOTO_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp'])
const calls: any[] = []
let id = 100
const MODE = ${JSON.stringify(mode)}
const bot = { api: {
  sendMessage: async (_c: any, t: string) => { calls.push(['text', t]); return { message_id: id++ } },
  sendPhoto: async (_c: any, i: any, o: any) => { calls.push(['photo', i.p, o?.caption ?? null]); return { message_id: id++ } },
  sendDocument: async (_c: any, i: any, o: any) => { calls.push(['doc', i.p, o?.caption ?? null]); return { message_id: id++ } },
  sendVideo: async (_c: any, i: any) => { calls.push(['video', i.p]); return { message_id: id++ } },
  sendMediaGroup: async (_c: any, media: any[], o: any) => {
    if (MODE === 'reject') throw new GrammyError('Bad Request: PHOTO_INVALID_DIMENSIONS')
    if (MODE === 'network') throw new Error('fetch failed')
    calls.push(['album', media.map(m => m.media.p), media.map(m => m.caption ?? null), o?.reply_parameters?.message_id ?? null])
    return media.map(() => ({ message_id: id++ }))
  },
} }
const args: any = ${JSON.stringify(args)}
const chat_id = '1'
const text: string = args.text
const reply_to = args.reply_to
const files: string[] = args.files
const parseMode = undefined
const limit = 4096, mode = 'length', replyMode = 'first'
const chunk = (t: string) => [t]
try {
${source.slice(start, end)}
  console.log(JSON.stringify({ calls, sentIds }))
} catch (err) {
  console.log(JSON.stringify({ calls, error: String(err) }))
}
`;
  const dir = mkdtempSync(join(tmpdir(), "plugin-album-"));
  try {
    const file = join(dir, "h.ts");
    writeFileSync(file, harness);
    const r = spawnSync(bun, ["run", file], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split("\n").at(-1));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const skipRun = !hasPlugin ? "плагин не установлен" : !bun ? "нет bun" : false;

test("альбом: картинки подряд — одно сообщение, порядок и подпись сохранены", { skip: skipRun }, () => {
  const src = patchedSource();
  const r = runLoop(src, { text: "Серия 4", reply_to: 7, files: ["a.png", "b.jpg", "c.pdf", "d.png"] });
  assert.deepEqual(r.calls, [
    ["album", ["a.png", "b.jpg"], ["Серия 4", null], 7],
    ["doc", "c.pdf", null],
    ["photo", "d.png", null],
  ]);
  assert.equal(r.sentIds.length, 4, "id каждого фото альбома в ответе");
});

test("альбом: 12 картинок — альбомы 10 и 2", { skip: skipRun }, () => {
  const files = Array.from({ length: 12 }, (_, i) => `p${i}.png`);
  const r = runLoop(patchedSource(), { text: "Серия", files });
  assert.deepEqual(r.calls.map((c) => [c[0], c[1].length]), [["album", 10], ["album", 2]]);
});

test("альбом: явный отказ Telegram — по одной; обрыв сети — ошибка без повтора", { skip: skipRun }, () => {
  const src = patchedSource();
  const rejected = runLoop(src, { text: "x", files: ["a.png", "b.png"] }, "reject");
  assert.deepEqual(rejected.calls, [["photo", "a.png", "x"], ["photo", "b.png", null]]);
  const network = runLoop(src, { text: "x", files: ["a.png", "b.png"] }, "network");
  assert.deepEqual(network.calls, [], "ничего не отправлено повторно");
  assert.match(network.error, /fetch failed/);
});

test("альбом: одна картинка и файлы без картинок — как раньше", { skip: skipRun }, () => {
  const src = patchedSource();
  assert.deepEqual(runLoop(src, { text: "x", files: ["a.png"] }).calls, [["photo", "a.png", "x"]]);
  assert.deepEqual(runLoop(src, { text: "x", files: ["a.pdf", "b.png", "c.pdf"] }).calls, [["doc", "a.pdf", "x"], ["photo", "b.png", null], ["doc", "c.pdf", null]]);
});
