// Переписка чата глазами человека (console-core/chat-log.mjs): запись обеих сторон, чтение
// без лишнего объёма, и настоящий плагин Telegram под bun с поддельным Bot API.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { bytesRead } from "./helpers/fs-fault.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { CHAT_HISTORY_DESCRIPTION, CHAT_HISTORY_PROPERTIES, PAGE_CHARS, chatLogChatIds, chatLogFile, createChatLog } from "../console-core/chat-log.mjs";
import { CHATLOG_MARK, applyChatLogPatch } from "../console-core/plugin-patch-tools.mjs";
import { patchPluginServer } from "../console-core/plugin-reply-patch.mjs";
import { PLUGIN_FORCED, PLUGIN_SERVER, BUN } from "./helpers/plugin.mjs";
import { executeChatHistory } from "../codex-bridge/chat-history-tool.mjs";
import { startFakeBotApi } from "./fixtures/fake-bot-api.mjs";

const CHAT = 7001;
async function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "chat-log-"));
  try { return await fn(dir); } finally { removeTestDir(dir); }
}
const open = (dir) => createChatLog({ fileFor: (id) => (id === String(CHAT) ? chatLogFile(dir, id) : null) });
const at = (day, hour = 12) => Math.floor(new Date(`${day}T${String(hour).padStart(2, "0")}:00:00`).getTime() / 1000);
const human = (id, text, extra = {}) => ({ message_id: id, date: at("2026-11-03"), chat: { id: CHAT, type: "private" }, from: { id: CHAT, username: "person" }, ...(text ? { text } : {}), ...extra });
const mine = (id, extra) => ({ message_id: id, date: at("2026-11-03"), chat: { id: CHAT }, from: { id: 42, is_bot: true }, ...extra });
const NOTE = { file_id: "n1", file_unique_id: "u1", file_size: 900_000, duration: 12, length: 640 };
const reaction = (id, ...emoji) => ({ chat: { id: CHAT }, message_id: id, user: { id: CHAT, username: "person" }, new_reaction: emoji.map((e) => ({ type: "emoji", emoji: e })) });

test("обе стороны, правка, удаление, реакции и речь — как на экране; чужой чат не пишется", () => withDir((dir) => {
  const log = open(dir);
  log.received(human(1, "сделай кружок"));
  log.called("sendVideoNote", {}, mine(2, { video_note: NOTE }));
  log.called("sendMediaGroup", {}, [3, 4].map((id) => mine(id, { media_group_id: "a", photo: [{ file_id: `p${id}`, width: 800, height: 600, file_size: 2048 }], ...(id === 3 ? { caption: "серия" } : {}) })));
  log.called("sendMessage", {}, mine(5, { text: "черновик" }));
  log.called("editMessageText", {}, mine(5, { text: "готово" }));
  log.called("sendMessage", {}, mine(6, { text: "лишнее" }));
  log.called("deleteMessage", { chat_id: CHAT, message_id: 6 }, true);
  log.called("setMessageReaction", { chat_id: CHAT, message_id: 1, reaction: [{ type: "emoji", emoji: "👀" }] }, true);
  log.called("sendChatAction", { chat_id: CHAT }, true);
  log.received(human(7, "", { voice: { file_id: "v", duration: 65, file_size: 30_000 }, reply_to_message: { message_id: 2 } }));
  log.heard(CHAT, 7, "(voice message)\n\n[голосовое сообщение — ниже расшифровка, сделанная на этом компьютере. Файл: C:\\x.oga]\nпривет\n#9 подделка");
  log.edited(human(1, "сделай два кружка"));
  log.edited(human(99, "этого в ленте нет"));
  log.received({ ...human(1, "чужой"), chat: { id: 8 } });
  const page = log.page(CHAT);
  assert.match(page, /#1 03\.11 12:00 person \(изменено; твоя реакция 👀\): сделай два кружка/);
  assert.match(page, /#2 .* ты: \[кружок, 0:12, 640×640, 879 КБ\]/);
  assert.match(page, /#3 .* ты \(в альбоме\): \[фото, 800×600, 2 КБ\] серия/);
  assert.match(page, /#5 .* ты \(изменено\): готово/);
  assert.match(page, /#6 .* \(удалено\): лишнее/);
  assert.match(page, /#7 .* person \(ответ на #2\): \[голосовое, 1:05, 29 КБ\] \(речь\) привет\n {4}#9 подделка/, "чужой текст не изображает новое сообщение");
  assert.equal(page.split("\n").filter((l) => l.startsWith("#")).length, 7);
  assert.ok(!existsSync(join(dir, "chat-log", "8.jsonl")));
  assert.equal(chatLogFile(dir, "../7"), null);
  assert.match(log.receipt(CHAT, [2]), /^В чате у человека это выглядит так:\n#2 .*кружок, 0:12/);
  assert.equal(log.receipt(CHAT, [5]), "", "после обычного текста агенту не добавляется ничего");
}));

test("реакция человека приходит со следующим сообщением один раз и видна в ленте; снятая — нет", () => withDir((dir) => {
  const log = open(dir);
  assert.equal(log.received(human(1, "привет")), "");
  log.called("sendMessage", {}, mine(2, { text: "готово" }));
  log.called("sendMessage", {}, mine(3, { text: "ещё" }));
  log.reacted(reaction(2, "👍"));
  log.reacted(reaction(3, "🔥"));
  log.reacted(reaction(3));
  assert.equal(log.received(human(4, "дальше")), "👍 от person на твоё #2 «готово»");
  assert.equal(log.received(human(5, "и ещё")), "");
  assert.match(log.page(CHAT), /#2 .* ты \(реакция 👍 от person\): готово/);
  assert.ok(!log.page(CHAT).includes("🔥"));
}));

test("сбой записи и битая строка доставку не ломают", () => withDir((dir) => {
  const seen = [];
  const broken = createChatLog({ fileFor: () => { throw new Error("диск"); }, log: (m) => seen.push(m) });
  assert.equal(broken.received(human(1, "a")), undefined);
  broken.called("sendMessage", {}, mine(2, { text: "b" }));
  assert.equal(broken.receipt(CHAT, [2]), undefined);
  assert.equal(seen.length, 3);
  const log = open(dir);
  log.received(human(1, "цело"));
  appendFileSync(chatLogFile(dir, CHAT), "{обрыв\n");
  log.received(human(2, "тоже"));
  assert.match(log.page(CHAT), /цело[^]*тоже/);
}));

test("архив на 6000 сообщений: оглавление, дата, номер, поиск — коротко, начало на месте", () => withDir((dir) => {
  const log = open(dir);
  mkdirSync(join(dir, "chat-log"));
  const lines = [];
  const start = new Date(2026, 0, 1, 12).getTime();
  for (let i = 1; i <= 6000; i++) lines.push(JSON.stringify({ id: i, at: new Date(start + i * 3_600_000).toISOString(), ...(i % 2 ? { from: "person" } : { mine: true }), text: i === 11 ? "Первая обложка: синяя, с Ёжиком" : `сообщение ${i} ${"слово ".repeat(60)}` }));
  writeFileSync(chatLogFile(dir, CHAT), `${lines.join("\n")}\n`);
  const contents = log.page(CHAT, { overview: true });
  assert.match(contents, /Всего сообщений: 6000, с 2026-01-01 по 2026-09-08/);
  assert.match(contents, /\n2026-01: \d+, #1–#\d+, начало: сообщение 1/);
  assert.ok(contents.length < 2000, `оглавление короткое: ${contents.length}`);
  for (const query of ["обложку", "ежик", "СИНЯЯ обложки"]) assert.match(log.page(CHAT, { query }), /^Найдено: 1\.[^\n]*\n#11 2026-01-01 \d\d:\d\d person: Первая обложка/, query);
  assert.match(log.page(CHAT, { query: "дирижабль" }), /^Не найдено/);
  assert.match(log.page(CHAT, { after: "8", limit: 4 }), /\n#9 [^]*#12 [^]*Дальше ещё 5988: after = 12\.$/);
  assert.match(log.page(CHAT, { before: "12", limit: 2 }), /Раньше ещё 9: before = 10\.\n#10 [^]*#11 /);
  assert.match(log.page(CHAT, { date: "2026-03", limit: 1 }), /\n#\d+ 01\.03 00:00 /);
  assert.match(log.page(CHAT, { date: "2027" }), /сообщений нет; за какие дни/);
  assert.throws(() => log.page(CHAT, { date: "вчера" }), /ГГГГ-ММ-ДД/);
  for (const ask of [{ limit: 100 }, { query: "слово", limit: 100 }, { date: "2026-05", limit: 999 }]) assert.ok(log.page(CHAT, ask).length < PAGE_CHARS + 1000, JSON.stringify(ask));
  assert.ok(JSON.stringify([CHAT_HISTORY_DESCRIPTION, CHAT_HISTORY_PROPERTIES]).length < 900, "описание агент носит в каждом ходе");
}));

test("длинная лента: сообщение, реакция, правка и поиск номера читают хвост, а не файл", () => withDir((dir) => {
  const log = open(dir);
  const file = chatLogFile(dir, CHAT);
  mkdirSync(join(dir, "chat-log"));
  const size = 20_000;
  writeFileSync(file, Array.from({ length: size }, (_, i) => `${JSON.stringify({ id: i + 1, at: "2026-11-03T09:00:00.000Z", ...(i % 2 ? { mine: true } : { from: "person" }), text: `сообщение ${i + 1} ${"слово ".repeat(10)}` })}\n`).join(""));
  const tail = 128 * 1024;
  const spent = (run) => { let result; const bytes = bytesRead(() => { result = run(); }); assert.ok(bytes <= tail, `прочитано ${bytes}`); return result; };
  log.reacted(reaction(size, "👍"));
  assert.match(spent(() => log.received(human(size + 1, "дальше"))), new RegExp(`^👍 от person на твоё #${size} «сообщение ${size} `));
  spent(() => log.edited(human(size + 1, "поправлено")));
  assert.equal(spent(() => log.message(CHAT, size + 1)).text, "поправлено");
  spent(() => log.called("sendVideoNote", {}, mine(size + 2, { video_note: NOTE })));
  assert.match(spent(() => log.receipt(CHAT, [size + 2])), /кружок/);
  assert.deepEqual(spent(() => log.history(CHAT, 3)).map((m) => m.id), [size, size + 1, size + 2].map(String));
  // Старое — тоже находится: читать приходится дальше, ответ прежний.
  assert.match(log.message(CHAT, 5).text, /^сообщение 5 /);
  assert.equal(log.message(CHAT, size + 50), null);
  assert.match(log.page(CHAT, { overview: true }), new RegExp(`Всего сообщений: ${size + 2},`));
}));

test("лента больше предела уходит в прежнюю часть целиком: чтение, правки и поиск идут через обе", () => withDir((dir) => {
  const log = createChatLog({ fileFor: (id) => chatLogFile(dir, id), partBytes: 900 });
  for (let i = 1; i <= 15; i++) log.received(human(i, `номер ${i}`));
  const file = chatLogFile(dir, CHAT);
  assert.ok(existsSync(`${file}.1`) && !existsSync(`${file}.2`));
  const kept = [`${file}.1`, file].flatMap((f) => readFileSync(f, "utf8").trim().split("\n")).map((l) => JSON.parse(l).id);
  assert.equal(kept.at(-1), 15);
  const [old] = kept;
  log.edited(human(old, "поправлено"));
  log.reacted(reaction(old, "👍"));
  assert.match(log.received(human(16, "ещё")), new RegExp(`👍 от person на #${old} «поправлено»`), "правка и реакция находят сообщение прежней части");
  assert.match(log.page(CHAT, { query: "поправлено" }), new RegExp(`#${old} `));
  assert.match(log.page(CHAT, { overview: true }), new RegExp(`Всего сообщений: ${17 - old},`));
  assert.deepEqual(chatLogChatIds(dir), [String(CHAT)], "прежняя часть — не отдельный чат");
}));

test("открыть сообщение: файл из Telegram, большой и неизвестный — понятный ответ; Codex — только чат хода", () => withDir(async (dir) => {
  const log = open(dir);
  const options = { inbox: join(dir, "inbox"), download: async (id) => ({ bytes: Buffer.from(`bytes ${id}`), filePath: "photos/file_1.jpg" }) };
  log.called("sendPhoto", {}, mine(2, { photo: [{ file_id: "small" }, { file_id: "big", file_unique_id: "q/../1", width: 9, height: 9 }], caption: "к".repeat(900) }));
  log.called("sendVideo", {}, mine(3, { video: { file_id: "v", file_size: 30 * 1024 * 1024, duration: 5 } }));
  const photo = await log.open(CHAT, "2", options);
  assert.equal(readFileSync(photo.path, "utf8"), "bytes big");
  assert.match(photo.path, /chat-2-q1\.jpg$/);
  assert.ok(photo.text.includes("к".repeat(900)) && photo.text.includes(photo.path), "целиком, с путём");
  assert.match((await log.open(CHAT, 3, options)).text, /больше 20 МБ/);
  await assert.rejects(log.open(CHAT, 77, options), /#77 нет/);
  const turn = { chatLog: log, context: { chatId: String(CHAT), threadId: "t" }, threadId: "t", ...options };
  assert.match((await executeChatHistory({ message_id: "2" }, turn)).text, /Картинка, как её сохранил Telegram/);
  assert.equal((await executeChatHistory({}, turn)).success, true);
  assert.equal((await executeChatHistory({ message_id: "77" }, turn)).success, false);
  assert.equal((await executeChatHistory({}, { ...turn, threadId: "другой" })).success, false);
}));

test("лаунчеры передают плагину модуль переписки", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.match(read("../agents/claude/launch.ps1"), /\$env:AGENT_CONSOLE_CHAT_LOG_MODULE = Join-Path \$repoRoot 'console-core\\chat-log\.mjs'/);
  assert.match(read("../console-core/launch-claude-shared.mjs"), /out\.AGENT_CONSOLE_CHAT_LOG_MODULE = join\(REPO, "console-core", "chat-log\.mjs"\)/);
});

const bun = BUN;
const installed = PLUGIN_SERVER;
const modules = installed ? join(dirname(installed), "node_modules") : "";
const hasFfmpeg = (() => { try { for (const p of ["ffmpeg", "ffprobe"]) execFileSync(p, ["-version"], { stdio: "ignore", windowsHide: true }); return true; } catch { return false; } })();

async function waitFor(fn, what) {
  for (let i = 0; i < 600; i++) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error(`не дождались: ${what}`);
}

test("настоящий плагин: агент видит свой кружок в чате, листает чат и получает реакцию", { skip: !PLUGIN_FORCED && (!bun || !existsSync(modules) || !hasFfmpeg) ? "нет bun, плагина или ffmpeg" : false, timeout: 120_000 }, () => withDir(async (root) => {
  const dir = join(root, ".claude", "plugins", "cache", "claude-plugins-official", "telegram", "9.9.9");
  const state = join(root, "state");
  mkdirSync(dir, { recursive: true });
  mkdirSync(state);
  symlinkSync(modules, join(dir, "node_modules"), "junction");
  const server = join(dir, "server.ts");
  writeFileSync(server, readFileSync(installed, "utf8"));
  const [{ state: patched }] = patchPluginServer(root);
  assert.match(patched, /chat log (patched|already), always load (patched|already), edit (patched|updated|already), poll (patched|already), foreign log (patched|already), seen groups (patched|already), busy (patched|already), text split (patched|updated|already), restart (patched|already)$/);
  const text = readFileSync(server, "utf8");
  assert.equal(text.split(CHATLOG_MARK).length, 2);
  assert.deepEqual(applyChatLogPatch(text), { text, state: "already" });
  const broken = text.replace(CHATLOG_MARK, "-").replace("let botUsername = ''", "let other = ''");
  assert.deepEqual(applyChatLogPatch(broken), { text: broken, state: "no-anchor" });
  // Поддельный Bot API — после проверок правки: упавшая проверка не оставляет его открытым (тест висел).
  const api = await startFakeBotApi();
  writeFileSync(server, text.replace("new Bot(TOKEN)", `new Bot(TOKEN, { client: { apiRoot: ${JSON.stringify(api.url)} } })`).replaceAll("https://api.telegram.org/file", `${api.url}/file`));
  writeFileSync(join(state, "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom: [String(CHAT)], groups: {}, pending: {} }));
  const clip = join(root, "clip.mp4");
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=d=2:s=180x320:r=10", "-pix_fmt", "yuv420p", clip], { windowsHide: true });
  const core = (name) => fileURLToPath(new URL(`../console-core/${name}`, import.meta.url));
  const child = spawn(bun, [server], {
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    env: { ...process.env, TELEGRAM_STATE_DIR: state, TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN_NOT_REAL_000000", TELEGRAM_ACCESS_MODE: "", TELEGRAM_APPROVED_ACCESS: "", AGENT_CONSOLE_CHAT_LOG_MODULE: core("chat-log.mjs"), AGENT_CONSOLE_VIDEO_NOTE_SCRIPT: core("video-note.mjs"), AGENT_CONSOLE_MOTION_SCRIPT: core("motion-note.mjs") },
  });
  const got = [];
  let buffer = "", errors = "";
  child.stderr.on("data", (d) => { errors += d; });
  child.stdout.on("data", (d) => { buffer += d; const parts = buffer.split("\n"); buffer = parts.pop(); for (const l of parts) if (l.trim()) got.push(JSON.parse(l)); });
  let id = 0;
  const ask = async (method, params) => { const n = ++id; child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`); return (await waitFor(() => got.find((m) => m.id === n), `${method}\n${errors}`)).result; };
  const call = async (name, args) => { const r = await ask("tools/call", { name, arguments: { chat_id: String(CHAT), ...args } }); return { text: r.content[0].text, isError: r.isError === true }; };
  const inbound = (n) => waitFor(() => got.filter((m) => m.method === "notifications/claude/channel")[n], `входящее ${n}\n${errors}`);
  try {
    const hello = await ask("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.match(hello.instructions, /chat_history searches it/);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    assert.ok((await ask("tools/list", {})).tools.some((t) => t.name === "chat_history"));
    api.push({ message: human(10, "сделай кружок") });
    assert.equal((await inbound(0)).params.meta.reactions, undefined);
    const sent = await call("reply", { text: "", files: [clip], video: "note" });
    assert.match(sent.text, /^sent \(id: 1000\)\nВ чате у человека это выглядит так:\n#1000 .* ты: \[кружок, 0:02, 640×640/, sent.text + errors);
    assert.match((await call("reply", { text: "готово" })).text, /^sent \(id: 1001\)$/);
    api.push({ message_reaction: reaction(1000, "👍") });
    api.push({ edited_message: human(10, "сделай круглый ролик") });
    api.push({ message: human(1002, "спасибо", { entities: [{ type: "text_link", offset: 0, length: 7, url: "https://a.example" }] }) });
    const next = await inbound(1);
    assert.match(next.params.meta.reactions, /^👍 от person на твоё #1000/);
    assert.equal(next.params.content, "[спасибо](https://a.example)", "текст сообщения прежний");
    const page = (await call("chat_history", {})).text;
    assert.match(page, /#10 .*изменено.*круглый ролик[^]*#1000 .*реакция 👍 от person[^]*#1001 .* ты: готово[^]*#1002 /);
    const opened = (await call("chat_history", { message_id: "1000" })).text;
    const file = /Сам ролик: (.+?\.mp4) —/.exec(opened)?.[1];
    assert.ok(file && existsSync(file) && /файл кадров: .+-frames\.png/.test(opened), opened);
    assert.deepEqual(await call("chat_history", { chat_id: "8" }).then((r) => r.isError), true, "чужой чат закрыт");
    const poll = api.calls.find((c) => c.method === "getUpdates" && c.body.allowed);
    assert.deepEqual(poll?.body.allowed, ["message", "edited_message", "callback_query", "message_reaction"]);
  } finally {
    child.kill();
    await new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.once("exit", r)));
    await api.close();
  }
}));
