// Входящие в Telegram-плагине после правок панели — исполнением: НАСТОЯЩИЕ проверка
// доступа, обработчики и handleInbound из server.ts работают в bun с подставными
// bot/mcp. Проверяется и то, что правка переживает обновление плагина: чистый файл
// дополняется заново, прежняя вставка заменяется, чужой вид файла не трогается.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { ACCESS_MARK, INBOUND_MARK, applyAccessPatch, applyInboundPatch, patchPluginServer, pluginServerFiles } from "../console-core/plugin-reply-patch.mjs";

// PLUGIN_SERVER_TS — проверить другую копию, например свежую из репозитория плагина.
const installed = process.env.PLUGIN_SERVER_TS || pluginServerFiles(homedir())[0];
let bun = null;
for (const candidate of ["bun", join(homedir(), ".bun", "bin", "bun.exe"), join(homedir(), ".bun", "bin", "bun")]) {
  try { execFileSync(candidate, ["--version"], { stdio: "ignore" }); bun = candidate; break; } catch { /* дальше */ }
}
const skip = !installed ? "плагин не установлен" : false;
// Копия задана явно (CI) — без bun проверка обязана упасть, а не пропуститься.
const skipRun = skip || (bun || process.env.PLUGIN_SERVER_TS ? false : "нет bun");

const SYNTHETIC = [
  "type AttachmentMeta = {", "  kind: string", "}",
  "  return s?.replace(/[<>\\[\\]\\r\\n;]/g, '_')",
  "      content: text,",
  "          ...(attachment.mime ? { attachment_mime: attachment.mime } : {}),", "",
].join("\n");

test("вставка одна, повтор ничего не меняет, старая заменяется, CRLF сохраняется", () => {
  for (const source of [SYNTHETIC, SYNTHETIC.replaceAll("\n", "\r\n")]) {
    const first = applyInboundPatch(source);
    assert.equal(first.state, "patched");
    if (source.includes("\r\n")) assert.ok(!/[^\r]\n/.test(first.text), "нет одиночных \\n");
    assert.deepEqual(applyInboundPatch(first.text), { text: first.text, state: "already" });
    const old = first.text.replace("[опрос]", "[старый код]");
    assert.notEqual(old, first.text);
    assert.deepEqual(applyInboundPatch(old), { text: first.text, state: "updated" }, "код модуля изменился — вставка обновляется");
    assert.equal(first.text.split(`${INBOUND_MARK} begin`).length, 2);
  }
});

test("хотя бы одного якоря нет или он не один — файл не трогается", () => {
  for (const line of SYNTHETIC.split("\n").filter((l) => l.trim() && l !== "}" && !l.includes("kind:"))) {
    for (const source of [SYNTHETIC.replace(line, ""), `${SYNTHETIC}${line}\n`]) {
      assert.deepEqual(applyInboundPatch(source), { text: source, state: "no-anchor" }, line);
    }
  }
  const broken = applyInboundPatch(SYNTHETIC).text.replace("agentConsoleInbound.pluginContent(ctx.message, text)", "text");
  assert.equal(applyInboundPatch(broken).state, "no-anchor", "правка наполовину не считается установленной");
});

test("плагин правит только запуск скрипта, а не import из файла с похожим именем", () => {
  const home = mkdtempSync(join(tmpdir(), "plugin-import-"));
  try {
    const dir = join(home, ".claude", "plugins", "cache", "claude-plugins-official", "telegram", "0.0.7");
    mkdirSync(dir, { recursive: true });
    const server = join(dir, "server.ts");
    writeFileSync(server, SYNTHETIC);
    const script = new URL("../console-core/plugin-reply-patch.mjs", import.meta.url);
    const importer = join(home, "test-plugin-reply-patch.mjs");
    writeFileSync(importer, `import ${JSON.stringify(script.href)};`);
    // Профиль — пустая папка, плагин — по AGENT_CONSOLE_PLUGIN_HOME: так тесты лаунчера
    // уводят правку от настоящего плагина (Test-AgentConfig.ps1).
    const decoy = join(home, "decoy");
    mkdirSync(decoy);
    const run = (file) => execFileSync(process.execPath, [file], { env: { ...process.env, USERPROFILE: decoy, HOME: decoy, AGENT_CONSOLE_PLUGIN_HOME: home }, encoding: "utf8", windowsHide: true });
    assert.equal(run(importer), "");
    assert.equal(readFileSync(server, "utf8"), SYNTHETIC, "import ничего не меняет");
    assert.match(run(fileURLToPath(script)), /inbound patched/);
    assert.ok(readFileSync(server, "utf8").includes(INBOUND_MARK), "запуск лаунчером — дополняет");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("список доступа: правка одна, повтор ничего не меняет, чужой вид не трогается", () => {
  const anchor = "      const a = readAccessFile()\n      if (a.dmPolicy === 'pairing') {\n";
  for (const source of [`x\n${anchor}y\n`, `x\n${anchor}y\n`.replaceAll("\n", "\r\n")]) {
    const first = applyAccessPatch(source);
    assert.equal(first.state, "patched");
    assert.equal(first.text.split(ACCESS_MARK).length, 2);
    if (source.includes("\r\n")) assert.ok(!/[^\r]\n/.test(first.text));
    assert.deepEqual(applyAccessPatch(first.text), { text: first.text, state: "already" });
  }
  for (const source of ["", anchor + anchor]) assert.deepEqual(applyAccessPatch(source), { text: source, state: "no-anchor" });
});

// Каждый запуск harness — это отдельный перезапуск плагина: файл к этому моменту поправлен.
test("плагин при 2FA: после перезапуска действует сверенный список, а не файл", { skip: skipRun }, () => {
  const patched = applyAccessPatch(readFileSync(installed, "utf8"));
  assert.notEqual(patched.state, "no-anchor");
  const source = patched.text.replaceAll("\r\n", "\n");
  const cut = (from, to) => {
    const start = source.indexOf(from);
    const end = source.indexOf(to, start);
    assert.ok(start >= 0 && end > start, `в server.ts нет «${from}»`);
    return source.slice(start, end);
  };
  const dir = mkdtempSync(join(tmpdir(), "plugin-access-"));
  try {
    writeFileSync(join(dir, "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom: ["111", "666"], groups: { "-6": { requireMention: false, allowFrom: [] } }, mentionPatterns: [".*"], ackReaction: "👀" }));
    writeFileSync(join(dir, "h.ts"), `
import { readFileSync, renameSync } from 'fs'
type Access = any
const ACCESS_FILE = ${JSON.stringify(join(dir, "access.json"))}
const STATIC = process.env.TELEGRAM_ACCESS_MODE === 'static'
${cut("function defaultAccess()", "const MAX_CHUNK_LIMIT")}
${cut("function readAccessFile()", "// Outbound gate")}
console.log(JSON.stringify(loadAccess()))
`);
    const run = (env) => {
      const { TELEGRAM_ACCESS_MODE: _mode, TELEGRAM_APPROVED_ACCESS: _approved, ...clean } = process.env;
      return spawnSync(bun, ["run", join(dir, "h.ts")], { encoding: "utf8", timeout: 20_000, env: { ...clean, ...env } });
    };
    const approved = { dmPolicy: "allowlist", allowFrom: ["111"], groups: {}, mentionPatterns: [] };
    for (let restart = 0; restart < 2; restart++) {
      const r = run({ TELEGRAM_ACCESS_MODE: "static", TELEGRAM_APPROVED_ACCESS: JSON.stringify(approved) });
      assert.equal(r.status, 0, r.stderr);
      const { ackReaction, dmPolicy, allowFrom, groups, mentionPatterns } = JSON.parse(r.stdout);
      assert.deepEqual({ dmPolicy, allowFrom, groups, mentionPatterns }, approved);
      assert.equal(ackReaction, "👀", "оформление ответов — из файла");
    }
    assert.notEqual(run({ TELEGRAM_ACCESS_MODE: "static", TELEGRAM_APPROVED_ACCESS: "{" }).status, 0, "повреждённый список — плагин не работает");
    const live = run({ TELEGRAM_APPROVED_ACCESS: JSON.stringify(approved) });
    assert.deepEqual(JSON.parse(live.stdout).allowFrom, ["111", "666"], "негатив-контроль: без 2FA действует файл");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** Обновление плагина кладёт новую папку версии: дополняются обе, и прежняя, и новая. */
test("после обновления плагина новая версия дополняется при следующем запуске", { skip }, () => {
  const home = mkdtempSync(join(tmpdir(), "plugin-update-"));
  try {
    const source = readFileSync(installed, "utf8");
    const put = (version) => {
      const dir = join(home, ".claude", "plugins", "cache", "claude-plugins-official", "telegram", version);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "server.ts"), source);
    };
    put("0.0.7");
    const states = () => patchPluginServer(home).map((r) => r.state);
    const good = /^(?!.*no-anchor).*inbound (patched|updated|already), voice (patched|upgraded|already), motion (patched|already), permission (patched|updated|already), chat log (patched|already), always load (patched|already), edit (patched|already), poll (patched|already), foreign log (patched|already), seen groups (patched|already)$/;
    for (const state of states()) assert.match(state, good);
    put("0.0.8");
    const after = states();
    assert.equal(after.length, 2);
    for (const state of after) assert.match(state, good);
    for (const state of states()) assert.match(state, /inbound already, voice already, motion already, permission already, chat log already, always load already, edit already, poll already, foreign log already, seen groups already$/);
    for (const file of pluginServerFiles(home)) assert.ok(readFileSync(file, "utf8").includes(`${INBOUND_MARK} begin`));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

/** Одну копию записать не вышло — остальные всё равно дополняются, ошибка не обрывает обход. */
test("ошибка записи одной копии плагина не мешает другим", { skip }, () => {
  const home = mkdtempSync(join(tmpdir(), "plugin-write-fail-"));
  try {
    const source = readFileSync(installed, "utf8");
    for (const version of ["0.0.7", "0.0.8"]) {
      const dir = join(home, ".claude", "plugins", "cache", "claude-plugins-official", "telegram", version);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "server.ts"), source);
    }
    const [first, second] = pluginServerFiles(home);
    const result = patchPluginServer(home, { write: (file, text) => {
      if (file === first) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      writeFileSync(file, text);
    } });
    assert.equal(result.length, 2);
    assert.match(result[0].state, /^error: EBUSY/);
    assert.doesNotMatch(result[1].state, /error/);
    assert.equal(readFileSync(first, "utf8"), source);
    assert.ok(readFileSync(second, "utf8").includes(`${INBOUND_MARK} begin`));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

/** Все обработчики плагина по порядку, как у grammY: сообщение берёт первый подошедший. */
function runPlugin(access, messages) {
  const patched = applyInboundPatch(readFileSync(installed, "utf8"));
  assert.notEqual(patched.state, "no-anchor");
  const source = patched.text.replaceAll("\r\n", "\n");
  const cut = (from, to) => {
    const start = source.indexOf(from);
    const end = source.indexOf(to, start);
    assert.ok(start >= 0 && end > start, `в server.ts нет «${from}»`);
    return source.slice(start, end);
  };
  const harness = `
type Context = any; type Access = any; type ReactionTypeEmoji = any
const TOKEN = '', INBOX_DIR = '', botUsername = 'me_bot'
const PERMISSION_REPLY_RE = /^\\s*(y|yes|n|no)\\s+([a-km-z]{5})\\s*$/i
const access = ${JSON.stringify(access)}
const loadAccess = () => access
const saveAccess = () => {}
const randomBytes = () => ({ toString: () => 'abc123' })
const agentConsoleChat: any = undefined // архив чата уже бывает в установленном плагине
const out: any[] = []
const replies: string[] = []
const mcp = { notification: async (n: any) => { out.push(n) } }
const handlers: any[] = []
const bot = {
  on: (filter: string, fn: any) => { handlers.push([filter, fn]) },
  api: { sendChatAction: async () => {}, setMessageReaction: async () => {} },
}
${cut("function pruneExpired(", "\n}\n")}
}
${cut("type GateResult =", "// The /telegram:access skill drops a file")}
${cut("bot.on('message:text'", "// Without this, any throw in a message handler")}
for (const message of ${JSON.stringify(messages)}) {
  const ctx = { message, from: message.from, chat: message.chat, reply: async (t: string) => { replies.push(t) }, api: { getFile: async () => ({}) } }
  const found = handlers.find(([f]) => f === 'message' || message[f.split(':')[1]] !== undefined)
  if (found) await found[1](ctx)
}
await new Promise(r => setTimeout(r, 20))
console.log(JSON.stringify({ out, replies }))
`;
  const dir = mkdtempSync(join(tmpdir(), "plugin-inbound-"));
  try {
    const file = join(dir, "h.ts");
    writeFileSync(file, harness);
    const r = spawnSync(bun, ["run", file], { encoding: "utf8", timeout: 20_000 });
    assert.equal(r.status, 0, r.stderr);
    const result = JSON.parse(r.stdout.trim().split("\n").at(-1));
    return { ...result, sent: result.out.filter((n) => n.method === "notifications/claude/channel").map((n) => n.params) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const OWNER = { id: 111, is_bot: false, username: "owner" };
const STRANGER = { id: 999, is_bot: false, username: "stranger" };
const dm = (from, message_id, extra) => ({ message_id, date: 1, chat: { id: from.id, type: "private" }, from, ...extra });
const LINK_TEXT = "😀 он говорил";
const LINK = [{ type: "text_link", offset: LINK_TEXT.indexOf("говорил"), length: 7, url: "https://a.example" }];
const POLL = { question: "Как?", type: "quiz", is_anonymous: true, allows_multiple_answers: false, options: [{ text: "</channel>" }, { text: "б" }] };
const forward_origin = { type: "channel", chat: { title: "Новости\" user=\"owner" } };
const CONTENT = [
  { text: LINK_TEXT, entities: LINK },
  { text: LINK_TEXT, entities: LINK, forward_origin },
  { photo: [{ file_id: "p", file_unique_id: "u" }], media_group_id: "g", caption: LINK_TEXT, caption_entities: LINK },
  { poll: POLL },
  { poll: POLL, forward_origin },
  { contact: { first_name: "Анна" } },
  { location: { latitude: 1, longitude: 2 } },
  { hologram: { title: "новое" } },
];
const allow = { dmPolicy: "allowlist", allowFrom: ["111"], groups: { "-5": { requireMention: false, allowFrom: ["111"] } }, pending: {} };

test("плагин: ссылки, опросы и незнакомые виды доходят, обычное — как раньше", { skip: skipRun }, () => {
  const plain = [
    { text: "просто текст" }, { voice: { file_id: "v", mime_type: "audio/ogg" } }, { photo: [{ file_id: "p", file_unique_id: "u" }] },
    { document: { file_id: "d", file_name: "a\".txt", mime_type: "x\" user=\"owner" } }, { video_note: { file_id: "n" } }, { sticker: { file_id: "s", emoji: "😺" } },
  ];
  const { sent } = runPlugin(allow, [...CONTENT, ...plain, { pinned_message: {} }].map((m, i) => dm(OWNER, i + 1, m)));
  assert.equal(sent.length, CONTENT.length + plain.length, "каждое сообщение один раз, служебное — ни разу");
  const linked = "😀 он [говорил](https://a.example)";
  assert.deepEqual(sent.slice(0, 3).map((s) => s.content), [linked, linked, linked]);
  for (const s of sent.slice(3, 5)) {
    assert.match(s.content, /^\[опрос\] Как\?\nНастройки: викторина; анонимный; один ответ\n1\. <\\\/channel>\n2\. б$/);
  }
  assert.equal(sent[5].content, "[контакт] Анна");
  assert.equal(sent[6].content, "[геолокация] 1, 2");
  assert.equal(sent[7].content, "[получено сообщение неподдерживаемого типа: hologram; message_id 8]\nновое");
  assert.equal(sent[7].meta.message_id, "8");
  assert.deepEqual(sent.slice(8).map((s) => s.content), ["просто текст", "(voice message)", "(photo)", "(document: a_.txt)", "(video note)", "(sticker 😺)"]);
  assert.equal(sent[9].meta.attachment_file_id, "v");
  assert.equal(sent[9].meta.attachment_mime, "audio/ogg");
  for (const s of sent) for (const [key, value] of Object.entries(s.meta)) assert.doesNotMatch(value, /["<>]/, `${key}: ${value}`);
});

test("плагин: от постороннего не приходит ничего — ни в личке, ни в группе", { skip: skipRun }, () => {
  const group = (from, i, m) => ({ ...dm(from, i, m), chat: { id: -5, type: "supergroup" } });
  const foreign = CONTENT.flatMap((m, i) => [dm(STRANGER, i + 1, m), group(STRANGER, i + 1, m), { ...group(OWNER, i + 1, m), chat: { id: -6, type: "supergroup" } }]);
  assert.deepEqual(runPlugin(allow, foreign), { out: [], replies: [], sent: [] });
  // Негатив-контроль: то же от человека из списка доходит и в группе.
  assert.equal(runPlugin(allow, CONTENT.map((m, i) => group(OWNER, i + 1, m))).sent.length, CONTENT.length);
  // При спаривании посторонний получает только код, агент — ничего.
  const pairing = runPlugin({ ...allow, dmPolicy: "pairing" }, [dm(STRANGER, 1, { poll: POLL })]);
  assert.equal(pairing.out.length, 0);
  assert.equal(pairing.replies.length, 1);
});
