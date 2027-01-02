// Роутер чатов сквозным прогоном (стенд — tests/helpers/chat-router.mjs): команды владельца в
// Telegram (/restart, /effort) и ступень рассуждения сессий чатов.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runRouter } from "../claude-router/router.mjs";
import { translator } from "../console-core/i18n.mjs";
import { isServiceText, serviceText } from "../console-core/service-text.mjs";
import { DO, GROUP, OWNER, STRANGER, dm, grp, sentTo, setup, waitFor } from "./helpers/chat-router.mjs";

// Команды владельца в Telegram (console-core/telegram-commands.mjs): /restart до сессии не доходит, спрашивает
// роутер, команду исполняет супервизор, итог пишет уже новый роутер.
test("/restart: меню у владельца, отказ группе и другому, кнопка — команда супервизору, итог — от нового роутера", async () => {
  const t = await setup({ spec: { sessionEnv: { AGENT_CONSOLE_ENGINE: "claude" } } });
  const texts = (key) => ["ru", "en"].map((lang) => { const tr = translator(lang); return serviceText(tr(key, { name: "agent-a" }), tr); });
  const commandsDir = join(t.consoleHome, "runtime", "commands");
  const commands = () => (existsSync(commandsDir) ? readdirSync(commandsDir).filter((n) => n.endsWith(".json")).map((n) => JSON.parse(readFileSync(join(commandsDir, n), "utf8"))) : []);
  try {
    mkdirSync(join(t.consoleHome, "runtime"), { recursive: true });
    writeFileSync(join(t.consoleHome, "runtime", "status.json"), JSON.stringify({ writtenAt: new Date().toISOString(), supervisor: { pid: process.pid, mode: "test" }, agents: [] }));
    const menu = await waitFor(() => t.api.calls.find((c) => c.method === "setMyCommands"), 15_000, "меню бота");
    assert.deepEqual(menu.body.scope, { type: "chat", chat_id: String(OWNER) });
    assert.deepEqual(menu.body.commands.map((c) => c.command), ["start", "help", "status", "restart", "model", "effort", "liver"]);

    const cmd = { entities: [{ type: "bot_command", offset: 0, length: 8 }] };
    t.api.push(grp("/restart", cmd));
    t.api.push(dm(STRANGER, "/restart", cmd));
    t.api.push(dm(OWNER, "/restart", cmd));
    const asked = await waitFor(() => sentTo(t.api, OWNER).find((b) => b.reply_markup), 15_000, "вопрос с кнопками");
    assert.ok(isServiceText(asked.text), asked.text);
    await waitFor(() => sentTo(t.api, GROUP).length && sentTo(t.api, STRANGER).length, 15_000, "отказы");
    for (const chat of [GROUP, STRANGER]) assert.ok(texts("restart.telegram.owner_only").includes(sentTo(t.api, chat)[0].text), `отказ ${chat}`);

    // Запрос записывается, когда Telegram вернул номер сообщения с кнопками, — чуть позже отправки.
    const request = await waitFor(() => { try { return JSON.parse(readFileSync(join(t.stateDir, "panel-restart.json"), "utf8")); } catch { return null; } }, 15_000, "запрос перезапуска");
    const yes = asked.reply_markup.inline_keyboard[0][0].callback_data;
    // Чужое нажатие той же кнопки — ничего; нажатие владельца — команда.
    t.api.push({ callback_query: { id: "c0", from: { id: STRANGER, is_bot: false }, data: yes, message: { message_id: request.messageId, date: 1, chat: { id: STRANGER, type: "private" } } } });
    t.api.push({ callback_query: { id: "c1", from: { id: OWNER, is_bot: false }, data: yes, message: { message_id: request.messageId, date: 1, chat: { id: OWNER, type: "private" } } } });
    const [command] = await waitFor(() => { const c = commands(); return c.length ? c : null; }, 15_000, "команда супервизору");
    assert.deepEqual([command.action, command.target], ["restart", "claude:agent-a"]);
    await waitFor(() => t.api.calls.filter((c) => c.method === "answerCallbackQuery").length >= 2, 15_000, "ответы на нажатия");
    assert.equal(t.api.calls.filter((c) => c.method === "answerCallbackQuery").length, 2, "на оба нажатия — ответ");
    assert.ok(!t.turns().some((e) => e.ev === "start"), "сессия не поднималась: /restart до неё не дошёл");

    // Супервизор перезапустил: ответ в results, роутер — новый.
    mkdirSync(join(t.consoleHome, "runtime", "results"), { recursive: true });
    writeFileSync(join(t.consoleHome, "runtime", "results", `${command.id}.json`), JSON.stringify({ id: command.id, ok: true, message: "restarting", at: new Date().toISOString() }));
    await t.router.stop();
    t.router = await runRouter(t.spec, { env: t.env });
    const done = await waitFor(() => sentTo(t.api, OWNER).find((b) => b.reply_parameters?.message_id === request.messageId), 15_000, "итог перезапуска");
    assert.ok(texts("restart.telegram.done").includes(done.text), done.text);
    assert.equal(commands().length, 1, "второй команды нет");
  } finally { await t.close(); }
});

test("ступень рассуждения: claude отверг --effort — сессии чатов дальше без флага, чат не блокируется", async () => {
  const t = await setup({ spec: { effort: "max", sessionEnv: { AGENT_CONSOLE_ENGINE: "claude" } }, env: { FAKE_CLAUDE_EFFORTS: "low,medium,high" } });
  try {
    t.api.push(dm(OWNER, DO({ call: "reply", args: { text: "раз" } })));
    // Первое сообщение могло уйти в сессию, которая не поднялась, — второе точно дойдёт.
    await new Promise((r) => setTimeout(r, 3000));
    t.api.push(dm(OWNER, DO({ call: "reply", args: { text: "два" } })));
    await waitFor(() => sentTo(t.api, OWNER).some((b) => b.text === "раз" || b.text === "два"), 20_000, "ответ без ступени");
    const starts = t.turns().filter((e) => e.ev === "start");
    assert.ok(starts.length >= 1 && starts.every((s) => !s.args.includes("--effort")), "поднялась сессия без --effort");
    const status = JSON.parse(readFileSync(t.router.statusFile, "utf8"));
    assert.ok(!status.chats.find((c) => c.key === `dm-${OWNER}`)?.blocked, "чат не заблокирован");
  } finally { await t.close(); }
});

test("ступень рассуждения: сессии чатов — с --effort из спецификации; /effort владельца меняет реестр, до сессии не доходит и предлагает перезапуск", async () => {
  const t = await setup({ spec: { effort: "max", sessionEnv: { AGENT_CONSOLE_ENGINE: "claude" } } });
  try {
    writeFileSync(join(t.consoleHome, "config.json"), JSON.stringify({
      version: 1, projects: [{ id: "alpha", name: "A", workDir: t.workDir }],
      agents: [{ id: "agent-a", engine: "claude", project: "alpha", purpose: "Тест", effort: "max" }],
    }));
    mkdirSync(join(t.consoleHome, "runtime"), { recursive: true });
    writeFileSync(join(t.consoleHome, "runtime", "status.json"), JSON.stringify({ writtenAt: new Date().toISOString(), supervisor: { pid: process.pid, mode: "test" }, agents: [] }));
    t.api.push(dm(OWNER, DO({ call: "reply", args: { text: "думаю" } })));
    await waitFor(() => sentTo(t.api, OWNER).some((b) => b.text === "думаю"), 15_000, "ответ");
    const start = t.turns().find((e) => e.ev === "start");
    assert.equal(start.args[start.args.indexOf("--effort") + 1], "max", "флаг ступени у сессии чата");

    t.api.push(dm(OWNER, "/effort", { entities: [{ type: "bot_command", offset: 0, length: 7 }] }));
    const asked = await waitFor(() => sentTo(t.api, OWNER).find((b) => b.reply_markup), 15_000, "варианты ступени");
    assert.ok(isServiceText(asked.text), asked.text);
    const buttons = asked.reply_markup.inline_keyboard.flat();
    const en = translator("en");
    assert.equal(buttons.length, 7, "«По умолчанию», пять ступеней Claude и «Отмена»");
    assert.deepEqual(buttons.map((b) => b.text.startsWith("✓ ")), [false, false, false, false, false, true, false], "отмечена нынешняя — max");
    const request = await waitFor(() => { try { return JSON.parse(readFileSync(join(t.stateDir, "panel-effort.json"), "utf8")); } catch { return null; } }, 15_000, "запрос ступени");
    t.api.push({ callback_query: { id: "e1", from: { id: OWNER, is_bot: false }, data: buttons[0].callback_data, message: { message_id: request.messageId, date: 1, chat: { id: OWNER, type: "private" } } } });
    const offer = await waitFor(() => t.api.calls.find((c) => c.method === "editMessageText" && c.body.reply_markup), 15_000, "предложение перезапуска");
    assert.match(offer.body.reply_markup.inline_keyboard[0][0].callback_data, /^lvr-restart:yes:/);
    assert.ok([en, translator("ru")].some((tr) => offer.body.reply_markup.inline_keyboard[0][0].text === tr("restart.telegram.now")));
    const agent = JSON.parse(readFileSync(join(t.consoleHome, "config.json"), "utf8")).agents[0];
    assert.ok(!("effort" in agent), "«По умолчанию» — поля нет");
    assert.equal(t.turns().filter((e) => e.ev === "start").length, 1, "/effort до сессии не дошёл");
  } finally { await t.close(); }
});
