// Служебные сообщения панели в Telegram помечены «⚙️ Панель:» (console-core/service-text.mjs):
// владелец принял заглушку моста Codex «завершил задачу без текстового ответа» за слова агента
// (26.12.2026). Пометку ставят все отправители — мост Codex, вставка в плагин Claude, роутер
// чатов, сторож доступа; текст модели и пересланное не помечаются.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { availableLanguages, translator } from "../console-core/i18n.mjs";
import { SERVICE_PREFIX_KEY, isServiceText, serviceText } from "../console-core/service-text.mjs";
import { finalFallbackKey, finalReplyText } from "../codex-bridge/final-reply.mjs";
import { createPermissionRelay } from "../claude-router/permission-relay.mjs";
import { bridgeSource } from "./helpers/bridge-source.mjs";
import { routerSource } from "./helpers/router-source.mjs";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const langs = availableLanguages().map((l) => l.id);

test("пометка есть в каждом языке, ставится один раз и не дважды — даже чужим языком", () => {
  assert.ok(langs.length >= 2);
  for (const lang of langs) {
    const t = translator(lang);
    const prefix = t(SERVICE_PREFIX_KEY);
    assert.ok(prefix && prefix !== SERVICE_PREFIX_KEY, lang);
    const once = serviceText("Текст", t);
    assert.equal(once, `${prefix} Текст`, lang);
    assert.ok(isServiceText(once));
    assert.equal(serviceText(once, t), once, `${lang}: повтор не помечает второй раз`);
    for (const other of langs) assert.equal(serviceText(once, translator(other)), once, `${lang} → ${other}`);
  }
  const t = translator(langs[0]);
  assert.equal(serviceText("", t), "", "пустой текст остаётся пустым — его не шлют");
  assert.equal(serviceText("   ", t), "   ");
  assert.equal(isServiceText("обычный ответ агента"), false);
  assert.ok(isServiceText(serviceText("x")), "без переводчика — пометка запасного языка, а не голый текст");
});

test("мост Codex: заглушка хода помечена, ответ модели — нет", () => {
  for (const lang of langs) {
    const t = translator(lang);
    const empty = finalReplyText({ message: "", fallbackKey: finalFallbackKey({}), t });
    assert.equal(empty, serviceText(t("codex.final.empty"), t), lang);
    assert.ok(isServiceText(empty));
    assert.equal(finalReplyText({ message: "Готово, вот итог.", fallbackKey: null, t }), "Готово, вот итог.", "слова модели — как есть");
    assert.equal(finalReplyText({ message: "", fallbackKey: null, t }), "", "агент уже ответил письмом — ничего");
  }
});

test("мост Codex: каждый свой текст человеку идёт через say(), голым tr() — ни один", () => {
  const bridge = bridgeSource;
  assert.match(bridge, /function say\(key, params\) \{\s*return serviceText\(tr\(key, params\), tr\);/);
  // Голым tr("…") не уходит ни один текст: tr() остаётся для частей помеченного codex.status
  // (tr(условие ? "…" : "…")) и для перевода внутри say().
  assert.deepEqual([...bridge.matchAll(/\btr\("([\w.]+)"/g)].map((m) => m[1]), []);
  // «Сессия на чат»: занятость своего чата (own), в общем режиме — моста.
  assert.match(bridge, /busy: tr\(\(own \? slot\.activeTurn : anyActiveTurn\(\)\) \? "codex\.status\.busy" : "codex\.status\.idle"\)/);
  for (const key of ["codex.bridge_error", "codex.status", "codex.help", "codex.new.done", "codex.unsupported", "codex.busy_other_chat",
    "codex.delivery_error", "codex.recover.dispatch", "codex.error", "codex.login.telegram", "codex.final.files_failed", "codex.final.not_attached"]) {
    assert.ok(bridge.includes(`say("${key}"`), key);
  }
  // Тексты модулей (очередь, расписание) помечаются в точке отправки.
  assert.match(bridge, /reportInterrupted\(\(item, text\) => sendText\(item\.chatId, serviceText\(text, tr\)\)\)/);
  assert.match(bridge, /notifyOperator: \(text\) => \(ownerChat\(\) \? sendText\(ownerChat\(\), serviceText\(text, tr\)\)/);
  assert.match(bridge, /finalReplyText\(\{ message: response\.message, fallbackKey: fallback, t: tr \}\)/);
  // Указания и перенос переписки читает модель — их не помечать.
  assert.doesNotMatch(bridge, /say\("codex\.(instructions|carryover)\./);
  assert.doesNotMatch(read("codex-bridge/thread-carryover.mjs"), /serviceText/);
});

test("роутер чатов: вопрос о разрешении и его части помечены на языке панели", async () => {
  for (const lang of langs) {
    const t = translator(lang);
    const sent = [];
    const tg = { async call(method, params) { if (method === "sendMessage") sent.push(params); return { message_id: sent.length }; } };
    const relay = createPermissionRelay({ tg, ownerId: "1", timeoutMs: 60_000, t });
    const answer = relay.request({ key: "dm-1", label: "", profile: "full", args: { tool_name: "Bash", input: { command: "ls" } } });
    for (let i = 0; i < 100 && sent.length < 2; i++) await new Promise((r) => setTimeout(r, 1));
    assert.equal(sent.length, 2);
    for (const { text } of sent) assert.ok(text.startsWith(`${t(SERVICE_PREFIX_KEY)} `), `${lang}: ${text.slice(0, 40)}`);
    // Ответ владельца: неотвеченный вопрос держал бы процесс теста весь свой срок.
    await relay.handleCallback({ id: "c", data: sent[1].reply_markup.inline_keyboard[0][1].callback_data, from: { id: 1 } });
    assert.equal(JSON.parse((await answer).text).behavior, "deny");
  }
});

test("роутер чатов: свои ответы (/start, /help, /status, сопряжение) — через sendService, ответ сессии — без пометки", () => {
  const router = routerSource;
  assert.match(router, /const sendService = \(chatId, text\) => tg\.call\("sendMessage", \{ chat_id: chatId, text: serviceText\(text, panelT\) \}\);/);
  // Прямой sendMessage остался один — инструмент reply сессии.
  assert.equal(router.split('tg.call("sendMessage"').length - 1, 2, "sendService и reply");
  assert.match(router, /tg\.call\("sendMessage", \{ chat_id: chat\.chatId, text: chunks\[n\]/);
  assert.equal(router.split("await sendService(").length - 1, 2, "команды и сопряжение");
});

test("плагин Claude и сторож доступа: пометка в заголовке вопроса и в предупреждении владельцу", () => {
  assert.match(read("console-core/plugin-patch-permission.mjs"), /k === "title" \? serviceText\(t\("permission\.title"\), t\)/);
  assert.match(read("console-core/guard.mjs"), /text: serviceText\(message, panelTranslator\(env\)\)/);
});
