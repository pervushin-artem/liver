// Панель отвечает за занятого агента (console-core/busy-notice.mjs; docs/ЧАТЫ.md, «Агент занят
// долгим действием»): одно сообщение через две минуты ожидания, не после ответа агента, с
// пометкой панели на ru и en; подключение у роутера, моста Codex и плагина (вставка busy v1);
// правило памятки «долгое — в фоне» у каждого движка.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { BUSY_TEXT_KEY, BUSY_WAIT_MS, agentWorking, busyText, createBusyNotice, createPluginBusyNotice } from "../console-core/busy-notice.mjs";
import { writeNewsShown } from "../console-core/chat-news.mjs";
import { translator } from "../console-core/i18n.mjs";
import { isServiceText } from "../console-core/service-text.mjs";
import { BUSY_MARK, applyBusyPatch } from "../console-core/plugin-patch-panel-modules.mjs";
import { agentGuide } from "../console-core/agent-session.mjs";
import { ENGINES, engineOf } from "../console-core/engines.mjs";
import { localMemo } from "../codex-bridge/local-model.mjs";
import { BUN, PLUGIN_SERVER, pluginSkip } from "./helpers/plugin.mjs";
import { bridgeSource } from "./helpers/bridge-source.mjs";
import { routerSource } from "./helpers/router-source.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");
const MODULE = join(root, "console-core", "busy-notice.mjs");

let nextId = 1;
const dm = (chatId, extra = {}) => ({ message_id: nextId++, chat: { id: Number(chatId), type: "private" }, from: { id: Number(chatId), is_bot: false }, text: "привет", ...extra });

function setup({ busy = true, read: isRead = () => false } = {}) {
  let clock = 1_000_000;
  const sent = [];
  const notice = createBusyNotice({ send: async (chatId) => { sent.push(chatId); }, isBusy: () => (typeof busy === "function" ? busy() : busy), isRead, now: () => clock });
  return { notice, sent, advance: (ms) => { clock += ms; } };
}

test("ждёт две минуты, агент занят и молчит — одно сообщение; второе — только после ответа агента", async () => {
  const s = setup();
  s.notice.received(dm(42));
  s.advance(BUSY_WAIT_MS - 1000);
  assert.deepEqual(await s.notice.tick(), [], "рано");
  s.advance(1000);
  assert.deepEqual(await s.notice.tick(), ["42"]);
  s.notice.received(dm(42));
  s.advance(BUSY_WAIT_MS * 3);
  assert.deepEqual(await s.notice.tick(), [], "один раз на период ожидания");
  // Сама панель — не ответ агента.
  s.notice.called("sendMessage", { chat_id: "42", text: busyText(translator("ru")) });
  s.notice.received(dm(42));
  s.advance(BUSY_WAIT_MS);
  assert.deepEqual(await s.notice.tick(), []);
  s.notice.called("sendMessage", { chat_id: 42, text: "готово" });
  s.notice.received(dm(42));
  s.advance(BUSY_WAIT_MS);
  assert.deepEqual(await s.notice.tick(), ["42"], "агент ответил — новый период");
  assert.deepEqual(s.sent, ["42", "42"]);
});

test("агент ответил или поправил сообщение до срока — ничего; «печатает», реакция, свой текст панели — не ответ", async () => {
  for (const [method, payload, expected] of [
    ["sendMessage", { chat_id: "7", text: "уже смотрю" }, []],
    ["editMessageText", { chat_id: "7", message_id: 3, text: "правлю" }, []],
    ["sendPhoto", { chat_id: "7", caption: "снимок" }, []],
    ["sendChatAction", { chat_id: "7", action: "typing" }, ["7"]],
    ["setMessageReaction", { chat_id: "7", message_id: 1, reaction: [] }, ["7"]],
    ["sendMessage", { chat_id: "7", text: busyText(translator("en")) }, ["7"]],
    ["sendMessage", { chat_id: "8", text: "другому чату" }, ["7"]],
  ]) {
    const s = setup();
    s.notice.received(dm(7));
    s.notice.called(method, payload);
    s.advance(BUSY_WAIT_MS);
    assert.deepEqual(await s.notice.tick(), expected, `${method} ${JSON.stringify(payload)}`);
  }
});

test("агент не занят, уже прочитал, группа, бот — молчит; не занят к сроку — забыто", async () => {
  let busy = false;
  const s = setup({ busy: () => busy });
  s.notice.received(dm(1));
  s.advance(BUSY_WAIT_MS);
  assert.deepEqual(await s.notice.tick(), []);
  busy = true;
  s.advance(BUSY_WAIT_MS);
  assert.deepEqual(await s.notice.tick(), [], "свободный агент сам ответит: ожидание снято");

  const r = setup({ read: () => true });
  r.notice.received(dm(2));
  r.advance(BUSY_WAIT_MS);
  assert.deepEqual(await r.notice.tick(), [], "прочитано посреди хода — не «не видит»");

  const g = setup();
  g.notice.received({ message_id: 1, chat: { id: -100, type: "supergroup" }, from: { id: 5 }, text: "всем" });
  g.notice.received(dm(3, { from: { id: 3, is_bot: true } }));
  g.advance(BUSY_WAIT_MS);
  assert.deepEqual(await g.notice.tick(), []);
});

test("метка хода: занят тем же ходом, что шёл при приходе", async () => {
  let turn = { id: "t1" };
  let clock = 0;
  const sent = [];
  const notice = createBusyNotice({ send: (chatId) => { sent.push(chatId); }, isBusy: (chatId, { mark }) => Boolean(mark) && turn === mark, now: () => clock });
  notice.received(dm(9), turn);
  turn = { id: "t2" }; // прежний ход кончился, сообщение начало новый
  clock += BUSY_WAIT_MS;
  assert.deepEqual(await notice.tick(), []);
  notice.received(dm(9), turn);
  clock += BUSY_WAIT_MS;
  assert.deepEqual(await notice.tick(), ["9"]);
});

test("текст — с пометкой панели, на ru и en, о Ctrl+Esc", () => {
  for (const lang of ["ru", "en"]) {
    const t = translator(lang);
    const text = busyText(t);
    assert.ok(text.startsWith(t("panel.service_prefix")), text);
    assert.ok(isServiceText(text));
    assert.match(text, /Ctrl\+Esc/);
    assert.notEqual(t(BUSY_TEXT_KEY), BUSY_TEXT_KEY);
  }
  assert.notEqual(busyText(translator("ru")), busyText(translator("en")));
});

test("каждое ждущее — само по себе: позднее сообщение посреди хода не теряется за ранним, начавшим ход", async () => {
  let turn = null;
  let clock = 0;
  const notice = createBusyNotice({ send: () => {}, isBusy: (chatId, { mark }) => Boolean(mark) && turn === mark, now: () => clock });
  notice.received(dm(8), turn); // начало хода: метки ещё нет, сообщение — вход хода
  turn = { id: "t1" };
  clock += 60_000;
  notice.received(dm(8), turn); // «стоп» минутой позже, посреди хода
  clock += 60_000;
  assert.deepEqual(await notice.tick(), [], "первому пора, но он вход хода — молчит");
  clock += 60_000;
  assert.deepEqual(await notice.tick(), ["8"], "второе ждёт две минуты в том же ходе");
  turn = { id: "t2" };
  notice.received(dm(8), turn);
  clock += BUSY_WAIT_MS;
  assert.deepEqual(await notice.tick(), [], "одно на период: агент не писал, пока ждущее того хода не ушло");
  notice.answered("8");
  notice.received(dm(8), turn);
  clock += BUSY_WAIT_MS;
  assert.deepEqual(await notice.tick(), ["8"]);
});

test("прочитанное ждущее снимает ожидание: следующий период — новое сообщение", async () => {
  const read = new Set();
  const { notice, advance } = setup({ read: (chatId, id) => read.has(id) });
  const first = dm(6);
  notice.received(first);
  advance(BUSY_WAIT_MS);
  assert.deepEqual(await notice.tick(), ["6"]);
  read.add(first.message_id);
  advance(1);
  assert.deepEqual(await notice.tick(), []);
  notice.received(dm(6));
  advance(BUSY_WAIT_MS);
  assert.deepEqual(await notice.tick(), ["6"], "прежнее прочитано — период новый");
});

test("занят ли агент по снимку супервизора: «работает»", () => {
  const fleet = (state) => () => ({ running: true, agents: [{ key: "claude:a", state, since: "2026-12-28T09:55:00Z" }] });
  const env = { AGENT_CONSOLE_ENGINE: "claude", AGENT_CONSOLE_AGENT_ID: "a" };
  assert.equal(agentWorking(env, { read: fleet("working") }), true);
  assert.equal(agentWorking(env, { read: fleet("idle") }), false);
  assert.equal(agentWorking(env, { read: () => ({ running: false, agents: [] }) }), false, "супервизор не пишет снимок");
  assert.equal(agentWorking(env, { read: () => { throw new Error("битый"); } }), false);
  assert.equal(agentWorking({}, { read: fleet("working") }), false, "без id агента");
});

test("плагин: занятость — по снимку супервизора; прочитанное — вставкой сервера компьютера или входом хода (транскрипт)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "busy-plugin-"));
  try {
    const env = { AGENT_CONSOLE_HOME: join(dir, "home"), USERPROFILE: join(dir, "user"), AGENT_CONSOLE_ENGINE: "claude", AGENT_CONSOLE_AGENT_ID: "a", AGENT_CONSOLE_LANG: "en" };
    const status = (state) => writeFileSync(join(dir, "home", "runtime", "status.json"), JSON.stringify({
      writtenAt: new Date().toISOString(), supervisor: { pid: process.pid }, agents: [{ key: "claude:a", kind: "claude", state, since: new Date(Date.now() - 600_000).toISOString() }],
    }));
    mkdirSync(join(dir, "home", "runtime"), { recursive: true });
    status("working");
    const session = "0b6d2a3e-1f00-4c5e-9d1a-2b3c4d5e6f70";
    writeFileSync(join(dir, "session.id"), session);
    const transcriptDir = join(dir, "user", ".claude", "projects", "C--work");
    mkdirSync(transcriptDir, { recursive: true });
    const transcript = join(transcriptDir, `${session}.jsonl`);
    const deliver = (chatId, id) => writeFileSync(transcript, JSON.stringify({ type: "user", message: { role: "user", content: `<channel source="telegram" chat_id="${chatId}" message_id="${id}" user="g">стоп</channel>` } }) + "\n", { flag: "a" });
    writeFileSync(transcript, "");
    const sent = [];
    const notice = createPluginBusyNotice({ stateDir: dir, env, waitMs: 0, ticks: false, send: async (chatId, text) => { sent.push([chatId, text]); } });
    const seen = dm(5);
    notice.received(seen);
    writeNewsShown(dir, "5", seen.message_id);
    assert.deepEqual(await notice.tick(), [], "агент прочитал вставкой — не «не видит»");
    const input = dm(5);
    notice.received(input);
    deliver(5, input.message_id);
    deliver(55, input.message_id + 1000);
    assert.deepEqual(await notice.tick(), [], "сообщение начало следующий ход — оно уже у модели");
    const midTurn = dm(5);
    notice.received(midTurn);
    writeFileSync(transcript, JSON.stringify({ type: "attachment", attachment: { type: "queued_command", prompt: `<channel source="telegram" chat_id="5" message_id="${midTurn.message_id}" user="g">стоп</channel>` } }) + "\n", { flag: "a" });
    assert.deepEqual(await notice.tick(), [], "отдано посреди хода между действиями — агент его видел");
    notice.received(dm(5));
    assert.deepEqual(await notice.tick(), ["5"], "ждёт посреди хода — в транскрипте его нет");
    assert.deepEqual(sent, [["5", busyText(translator("en"))]]);
    status("idle");
    notice.called("sendMessage", { chat_id: "5", text: "ok" });
    notice.received(dm(5));
    assert.deepEqual(await notice.tick(), [], "агент свободен — молчит");
  } finally { removeTestDir(dir); }
});

test("правки без текста (кнопки) — не ответ агента", async () => {
  const { notice, advance } = setup();
  notice.received(dm(4));
  notice.called("editMessageReplyMarkup", { chat_id: 4, message_id: 1, reply_markup: {} });
  advance(BUSY_WAIT_MS);
  assert.deepEqual(await notice.tick(), ["4"]);
});

test("подключено у каждого отправителя: роутер, мост Codex, плагин и лаунчеры Claude", () => {
  const router = routerSource;
  assert.match(router, /onResult: \(method, payload, result\) => \{ chatLog\.called\(method, payload, result\); busy\.called\(method, payload\); \}/);
  assert.match(router, /if \(!fromBot\) busy\.received\(message\);/);
  assert.match(router, /busy\.tick\(\)\.catch\(/, "ошибка проверки не роняет роутер");
  assert.match(router, /busy\.answered\(chatIdOfKey\(key\)\)/, "отданное ходом снимает ожидание");
  const bridge = bridgeSource;
  assert.match(bridge, /onResult: \(method, payload, result\) => \{ chatLog\.called\(method, payload, result\); busyNotice\.called\(method, payload\); \}/);
  assert.match(bridge, /busyNotice\.received\(message, slots\.get\(slotKeyFor\(chatId, chatType\)\)\?\.activeTurn \?\? null\);/);
  assert.match(bridge, /startBusyTicks\(busyNotice/);
  assert.match(bridge, /if \(method === "item\/started"\) \{[\s\S]{0,300}busyNotice\.answered\(activeTurn\.chatId\)/, "новое действие после steer — модель видела добавленное");
  assert.match(read("agents/claude/launch.ps1"), /\$env:AGENT_CONSOLE_BUSY_NOTICE_MODULE = Join-Path \$repoRoot 'console-core\\busy-notice\.mjs'/);
  assert.match(read("console-core/launch-claude-shared.mjs"), /out\.AGENT_CONSOLE_BUSY_NOTICE_MODULE = join\(REPO, "console-core", "busy-notice\.mjs"\)/);
});

const SYNTHETIC = [
  "const bot = new Bot(TOKEN)",
  "let botUsername = ''",
  "async function handleInbound(ctx) {",
  "  if (permMatch) {",
  "    return",
  "  }",
  "",
  "  // Typing indicator — signals \"processing\" until we reply (or ~5s elapses).",
  "  void bot.api.sendChatAction(chat_id, 'typing').catch(() => {})",
  "}",
  "",
].join("\n");

test("вставка busy v1: один раз, после проверки доступа и перехвата разрешения; без якоря — не ставится", () => {
  for (const eol of ["\n", "\r\n"]) {
    const source = SYNTHETIC.replaceAll("\n", eol);
    const first = applyBusyPatch(source);
    assert.equal(first.state, "patched");
    assert.ok(first.text.includes(BUSY_MARK));
    assert.ok(first.text.indexOf("agentConsoleBusy?.received(ctx.message)") > first.text.indexOf("  if (permMatch) {"), "ответ на запрос разрешения — не ожидание");
    assert.ok(first.text.indexOf("agentConsoleBusy?.received(ctx.message)") < first.text.indexOf("sendChatAction"));
    assert.match(first.text, /process\.env\.AGENT_CONSOLE_BUSY_NOTICE_MODULE/);
    assert.deepEqual(applyBusyPatch(first.text), { text: first.text, state: "already" });
    if (eol === "\r\n") assert.doesNotMatch(first.text.replaceAll("\r\n", ""), /\n/, "переводы строк — как в файле");
  }
  for (const source of ["", SYNTHETIC.replace("let botUsername = ''", "let botUsername = 'x'"), SYNTHETIC + SYNTHETIC]) assert.equal(applyBusyPatch(source).state, "no-anchor");
});

test("настоящий плагин со вставкой busy разбирается bun, модуль грузится под bun", { skip: pluginSkip({ bun: true }), timeout: 120_000 }, () => {
  const patched = applyBusyPatch(readFileSync(PLUGIN_SERVER, "utf8"));
  assert.ok(["patched", "already"].includes(patched.state), patched.state);
  const dir = mkdtempSync(join(tmpdir(), "busy-bun-"));
  try {
    writeFileSync(join(dir, "server.ts"), patched.text);
    execFileSync(BUN, ["build", "--no-bundle", join(dir, "server.ts")], { windowsHide: true, stdio: "ignore" });
    const probe = join(dir, "probe.mjs");
    writeFileSync(probe, `const mod = await import(${JSON.stringify(pathToFileURL(MODULE).href)});\nconst n = mod.createPluginBusyNotice({ stateDir: ${JSON.stringify(dir)}, send: async () => {}, ticks: false });\nconsole.log(typeof n.received, typeof n.called);\n`);
    assert.equal(execFileSync(BUN, ["run", probe], { windowsHide: true, encoding: "utf8" }).trim(), "function function");
  } finally { removeTestDir(dir); }
});

test("памятка: долгое — в фоне, у каждого движка своими словами", () => {
  const base = { agentId: "a-bot", projectId: "a", projectDir: "/p", dataDir: "", home: "/h", usageHome: "/h", platform: "linux" };
  for (const engine of ENGINES) {
    if (engineOf(engine).modelServer) {
      // Модель этой машины и DeepSeek: памятка нарочно короткая, ход — не больше 12 действий,
      // опрос фоновой команды съел бы их; сообщения добавляет мост, молчание закрывает панель.
      assert.doesNotMatch(localMemo({ agentId: "a", projectId: "p", projectDir: "/p", outboxDir: "/o" }), /run_in_background|yield_time_ms/);
      continue;
    }
    const guide = agentGuide({ engine, ...base });
    if (engineOf(engine).harness === "claude") {
      assert.match(guide, /сообщения чата ждут его конца/, engine);
      assert.match(guide, /в фоне \(Bash, run_in_background\) и закончи ход: о конце придёт уведомление/, engine);
      assert.doesNotMatch(guide, /yield_time_ms/);
    } else {
      assert.match(guide, /Сообщение посреди хода ты видишь только после текущего действия/, engine);
      assert.match(guide, /коротким yield_time_ms и проверяй через write_stdin/, engine);
      assert.doesNotMatch(guide, /run_in_background/);
    }
  }
});
