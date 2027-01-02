// Альбом в Telegram-плагине (14.11.2026): картинки подряд — одним сообщением; GIF — анимацией
// (вставка animation v1), как у роутера и моста Codex.
// Проверка исполнением: настоящий цикл отправки из установленного server.ts после
// всех правок панели гоняется в bun с подставным bot.api.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ALBUM_MARK, ANIMATION_MARK, applyAlbumPatch, applyAnimationPatch, applyCaptionPatch, applyNotePatch, applyVideoPatch,
} from "../console-core/plugin-patch-media.mjs";
import { applyPluginPatches, PLUGIN_PATCHES } from "../console-core/plugin-reply-patch.mjs";
import { DELIVERY_MARK, applyDeliveryPatch } from "../console-core/plugin-patch-delivery.mjs";
import { applyReplyPatch } from "../console-core/plugin-patch-reply.mjs";
import { ANIMATION_EXTS, PHOTO_EXTS } from "../console-core/telegram-chat-actions.mjs";
import { PLUGIN_SERVER, BUN, pluginSkip } from "./helpers/plugin.mjs";

const installed = PLUGIN_SERVER;
const bun = BUN;

/** Плагин после всех правок панели (с нуля или поверх уже применённых). */
function patchedSource() {
  const src = readFileSync(installed, "utf8");
  // Порядок — как у patchPluginServer.
  const album = applyAlbumPatch(applyNotePatch(applyVideoPatch(applyCaptionPatch(applyReplyPatch(src).text).text).text).text);
  assert.ok(["patched", "already"].includes(album.state), album.state);
  const animation = applyAnimationPatch(album.text);
  assert.ok(["patched", "already"].includes(animation.state), animation.state);
  const delivery = applyDeliveryPatch(animation.text);
  assert.ok(["patched", "updated", "already"].includes(delivery.state), delivery.state);
  return delivery.text.replaceAll("\r\n", "\n");
}

test("альбом: якоря в установленном плагине находятся, правка одна", { skip: pluginSkip() }, () => {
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
  // Списки видов файла — те, что стоят в плагине после правок.
  const lists = ["PHOTO_EXTS", "agentConsoleAnimationExts"].map((name) => new RegExp(`^const ${name} = .*$`, "m").exec(source)?.[0]);
  assert.ok(lists.every(Boolean), "списки видов файла найдены");
  const delivery = source.slice(source.indexOf(`// ${DELIVERY_MARK} begin`), source.indexOf(`// ${DELIVERY_MARK} end`));
  assert.ok(delivery.includes("agentConsoleDelivery"), "вставка исхода отправки найдена");
  const harness = `
import { extname } from 'path'
class GrammyError extends Error { error_code: number; constructor(text: string, code = 400) { super(text); this.error_code = code } }
// Ошибка сети у grammy: своя HttpError, причина — в поле error.
const broken = (code: string) => Object.assign(new Error('Network request failed! fetch failed'), { error: Object.assign(new Error('fetch failed'), { code }) })
class InputFile { p: string; constructor(p: string) { this.p = p } }
${lists.join("\n")}
${delivery}
const calls: any[] = []
let id = 100
const MODE = ${JSON.stringify(mode)}
const bot = { api: {
  sendMessage: async (_c: any, t: string) => {
    if (MODE === 'text-network' && calls.length === 2) throw broken('ECONNRESET')
    calls.push(['text', t]); return { message_id: id++ }
  },
  sendPhoto: async (_c: any, i: any, o: any) => { calls.push(['photo', i.p, o?.caption ?? null]); return { message_id: id++ } },
  sendDocument: async (_c: any, i: any, o: any) => {
    if (MODE === 'document-network') throw broken('ECONNRESET')
    if (MODE === 'document-offline') throw broken('ConnectionRefused')
    calls.push(['doc', i.p, o?.caption ?? null]); return { message_id: id++ }
  },
  sendVideo: async (_c: any, i: any) => {
    calls.push(['video', i.p])
    if (MODE.startsWith('square')) {
      if (calls.length === 1) return { message_id: id++, video: { duration: 0 } }
      throw new GrammyError('Bad Request: refused')
    }
    if (MODE === 'flood') throw new GrammyError('Too Many Requests: retry after 5', 429)
    if (MODE === 'reject') throw new GrammyError('Bad Request: refused')
    if (MODE === 'gateway') throw new GrammyError('Bad Gateway', 502)
    if (MODE === 'network') throw broken('ECONNRESET')
    return { message_id: id++ }
  },
  deleteMessage: async (_c: any, m: number) => { calls.push(['delete', m]); if (MODE === 'square-stays') throw broken('ECONNRESET') },
  sendAnimation: async (_c: any, i: any, o: any) => { calls.push(['animation', i.p, o?.caption ?? null]); return { message_id: id++ } },
  sendMediaGroup: async (_c: any, media: any[], o: any) => {
    if (MODE === 'reject') throw new GrammyError('Bad Request: PHOTO_INVALID_DIMENSIONS')
    if (MODE === 'flood') throw new GrammyError('Too Many Requests: retry after 5', 429)
    if (MODE === 'gateway') throw new GrammyError('Bad Gateway', 502)
    if (MODE === 'network') throw broken('ECONNRESET')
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
const chunk = (t: string) => t.split("|")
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
    const r = spawnSync(bun, ["run", file], { windowsHide: true, encoding: "utf8", env: { ...process.env, AGENT_CONSOLE_LANG: "ru" } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split("\n").at(-1));
  } finally { removeTestDir(dir); }
}

const skipRun = pluginSkip({ bun: true });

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

test("видео и альбом: другим видом — только после явного отказа; обрыв и 5xx — ошибка без повтора", { skip: skipRun }, () => {
  const src = patchedSource();
  const video = (mode) => runLoop(src, { text: "x", files: ["a.mp4"], video: "video" }, mode);
  assert.deepEqual(video("reject").calls, [["video", "a.mp4"], ["doc", "a.mp4", "x"]], "отказ — документом, подпись с ним");
  for (const mode of ["network", "gateway", "flood"]) {
    const r = video(mode);
    assert.deepEqual(r.calls, [["video", "a.mp4"]], `${mode}: второй раз не ушло`);
    if (mode === "flood") assert.match(r.error, /retry after 5/);
    else assert.match(r.error, /не подтвердил/, "агент знает, что сообщение могло дойти");
    assert.deepEqual(runLoop(src, { text: "x", files: ["a.png", "b.png"] }, mode).calls, [], `${mode}: и альбом по одной не ушёл`);
  }
});

test("оборвавшийся ответ: агент узнаёт, что уже в чате и что под вопросом", { skip: skipRun }, () => {
  const src = patchedSource();
  const text = runLoop(src, { text: "раз|два|три", files: [] }, "text-network");
  assert.match(text.error, /сообщений: 2 \(id: 100, 101\).*не подтвердил.*Причина: .*fetch failed/);
  const file = runLoop(src, { text: "x", files: ["a.png", "b.pdf"] }, "document-network");
  assert.match(file.error, /сообщений: 1 \(id: 100\).*не подтвердил/);
  const offline = runLoop(src, { text: "x", files: ["a.png", "b.pdf"] }, "document-offline");
  assert.match(offline.error, /сообщений: 1 \(id: 100\)/);
  assert.doesNotMatch(offline.error, /не подтвердил/, "соединения не было — файл точно не ушёл");
});

test("ролик без размеров: остался в чате — номер у агента, документа нет; удалился — уходит документом", { skip: skipRun }, () => {
  const src = patchedSource();
  const stays = runLoop(src, { text: "x", files: ["a.mp4"], video: "video" }, "square-stays");
  assert.deepEqual(stays.calls, [["video", "a.mp4"], ["delete", 100], ["video", "a.mp4"]]);
  assert.match(stays.error, /сообщений: 1 \(id: 100\).*не подтвердил/);
  const removed = runLoop(src, { text: "x", files: ["a.mp4"], video: "video" }, "square-removed");
  assert.deepEqual(removed.calls.at(-1), ["doc", "a.mp4", "x"]);
});

test("плагин со всеми вставками прошлой версии получает delivery; повтор ничего не меняет", { skip: pluginSkip() }, () => {
  const original = readFileSync(installed, "utf8");
  for (const source of [original, original.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n")]) {
    // Прошлая версия панели — та же цепочка без delivery.
    const previous = applyPluginPatches(source, PLUGIN_PATCHES.filter(([name]) => name !== "delivery"));
    assert.ok(previous.states.every(([, state]) => state !== "no-anchor"), JSON.stringify(previous.states));
    const now = applyPluginPatches(previous.text);
    const states = Object.fromEntries(now.states);
    if (!source.includes(DELIVERY_MARK)) assert.equal(states.delivery, "patched");
    assert.deepEqual(now.states.filter(([name, state]) => name !== "delivery" && state !== "already"), []);
    assert.equal(now.text, applyPluginPatches(source).text, "тот же файл, что и при установке с нуля");
    const again = applyPluginPatches(now.text);
    assert.equal(again.text, now.text);
    assert.ok(again.states.every(([, state]) => state === "already"), JSON.stringify(again.states));
  }
});

test("исход отправки: вставка одна, прежний текст модуля обновляется, CRLF сохраняется, чужой файл не трогается", { skip: pluginSkip() }, () => {
  const lf = patchedSource();
  for (const source of [lf, lf.replaceAll("\n", "\r\n")]) {
    assert.equal(source.split(`// ${DELIVERY_MARK} begin`).length, 2);
    assert.equal(applyDeliveryPatch(source).state, "already");
    const old = source.replace("status >= 400", "status >= 401");
    assert.notEqual(old, source);
    assert.deepEqual(applyDeliveryPatch(old), { text: source, state: "updated" });
  }
  assert.equal(applyDeliveryPatch("const x = 1\n").state, "no-anchor");
  // Плагин, дополненный прежней версией панели: все остальные вставки уже стоят.
  const placed = applyDeliveryPatch(applyAnimationPatch(applyAlbumPatch(applyNotePatch(applyVideoPatch(applyCaptionPatch(readFileSync(installed, "utf8")).text).text).text).text).text);
  assert.notEqual(placed.state, "no-anchor");
});

test("альбом: одна картинка и файлы без картинок — как раньше", { skip: skipRun }, () => {
  const src = patchedSource();
  assert.deepEqual(runLoop(src, { text: "x", files: ["a.png"] }).calls, [["photo", "a.png", "x"]]);
  assert.deepEqual(runLoop(src, { text: "x", files: ["a.pdf", "b.png", "c.pdf"] }).calls, [["doc", "a.pdf", "x"], ["photo", "b.png", null], ["doc", "c.pdf", null]]);
});

test("GIF: списки видов файла в плагине — из ядра, правка одна", { skip: pluginSkip() }, () => {
  const out = patchedSource();
  assert.equal((out.match(new RegExp(ANIMATION_MARK, "g")) ?? []).length, 1);
  const set = (name) => JSON.parse(new RegExp(`^const ${name} = new Set\\((\\[.*\\])\\)$`, "m").exec(out)[1].replaceAll("'", '"'));
  assert.deepEqual(set("PHOTO_EXTS"), [...PHOTO_EXTS], "фото — как у роутера и моста Codex");
  assert.deepEqual(set("agentConsoleAnimationExts"), [...ANIMATION_EXTS]);
  assert.ok(out.includes(".gif as an animation"), "модель знает, как уйдёт GIF");
  assert.equal(applyAnimationPatch(out).state, "already");
  assert.equal(applyAnimationPatch("const x = 1\n").state, "no-anchor", "чужой файл не трогается");
});

test("GIF — анимацией, .png/.jpg/.webp — фото, .mp4 — документом или по video видео; GIF разрывает альбом", { skip: skipRun }, () => {
  const src = patchedSource();
  const one = (file, extra = {}) => runLoop(src, { text: "x", files: [file], ...extra }).calls;
  assert.deepEqual(one("a.gif"), [["animation", "a.gif", "x"]]);
  assert.deepEqual(one("b.png"), [["photo", "b.png", "x"]]);
  assert.deepEqual(one("c.JPG"), [["photo", "c.JPG", "x"]]);
  assert.deepEqual(one("d.webp"), [["photo", "d.webp", "x"]]);
  assert.deepEqual(one("e.mp4"), [["doc", "e.mp4", "x"]], "без video — документом, как у роутера");
  assert.deepEqual(one("e.mp4", { video: "video" }).map((c) => c.slice(0, 2)), [["video", "e.mp4"]]);
  assert.deepEqual(runLoop(src, { text: "Серия", files: ["b.png", "a.gif", "c.jpg", "d.webp"] }).calls, [
    ["photo", "b.png", "Серия"],
    ["animation", "a.gif", null],
    ["album", ["c.jpg", "d.webp"], [null, null], null],
  ]);
});
