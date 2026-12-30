// edit_message в Telegram-плагине (вставка edit v2) ведёт себя как общий editOwnMessage роутера
// и моста Codex (console-core/telegram-chat-actions.mjs): подпись файла — editMessageCaption на
// «no text in the message», неразобранная разметка — тот же текст обычным. Плагин наш модуль
// импортировать не может, поэтому настоящая ветка edit_message из server.ts после правки
// гоняется в bun с подставным bot.api на тех же случаях, что и editOwnMessage.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EDIT_MARK, applyEditPatch } from "../console-core/plugin-reply-patch.mjs";
import { editOwnMessage } from "../console-core/telegram-chat-actions.mjs";
import { BUN, PLUGIN_SERVER, pluginSkip } from "./helpers/plugin.mjs";

// Ветки исходного плагина, на которых стоят якоря вставки.
const UPSTREAM = [
  "      case 'react': {",
  "        await bot.api.setMessageReaction(args.chat_id as string, Number(args.message_id), [",
  "          { type: 'emoji', emoji: args.emoji as ReactionTypeEmoji['emoji'] },",
  "        ])",
  "      }",
  "      case 'edit_message': {",
  "        const editParseMode = editFormat === 'markdownv2' ? 'MarkdownV2' as const : undefined",
  "        const edited = await bot.api.editMessageText(",
  "          args.chat_id as string,",
  "          Number(args.message_id),",
  "          args.text as string,",
  "          ...(editParseMode ? [{ parse_mode: editParseMode }] : []),",
  "        )",
  "      }",
  "",
].join("\n");

test("вставка edit: ставится один раз, v1 обновляется до v2, чужой файл не трогается, CRLF", () => {
  for (const eol of ["\n", "\r\n"]) {
    const fresh = applyEditPatch(UPSTREAM.replaceAll("\n", eol));
    assert.equal(fresh.state, "patched");
    assert.equal((fresh.text.match(/agent-console: edit v/g) ?? []).length, 1, "одна метка");
    assert.ok(fresh.text.includes(EDIT_MARK));
    assert.match(fresh.text, /can't parse entities/);
    assert.match(fresh.text, /args\.emoji \? \[/, "пустой emoji снимает реакцию");
    assert.deepEqual(applyEditPatch(fresh.text), { text: fresh.text, state: "already" });
    if (eol === "\r\n") assert.doesNotMatch(fresh.text.replaceAll("\r\n", ""), /\n/, "переводы строк — как в файле");
  }
  assert.equal(applyEditPatch("const x = 1\n").state, "no-anchor");
});

/** Вставка v1, какой её ставили прежние версии панели: v2 без отката разметки. */
function v1Of(patched) {
  const start = patched.indexOf("        let edited: any\n        {");
  const end = patched.indexOf("\n        }\n", patched.indexOf("edited = await editAs(undefined)")) + "\n        }".length;
  return patched.slice(0, start) + [
    "        let edited: any",
    "        try {",
    "          edited = await bot.api.editMessageText(",
    "            args.chat_id as string,",
    "            Number(args.message_id),",
    "            args.text as string,",
    "            ...(editParseMode ? [{ parse_mode: editParseMode }] : []),",
    "          )",
    "        } catch (err) {",
    "          // Подпись к фото или файлу: текста у такого сообщения нет.",
    "          if (!/no text in the message/i.test(String((err as Error)?.message ?? err))) throw err",
    "          edited = await bot.api.editMessageCaption(args.chat_id as string, Number(args.message_id), { caption: args.text as string, ...(editParseMode ? { parse_mode: editParseMode } : {}) })",
    "        }",
  ].join("\n") + patched.slice(end);
}

test("вставка edit v1 → v2: заменяется, а не дублируется", () => {
  const fresh = applyEditPatch(UPSTREAM).text;
  const old = v1Of(fresh).replace(EDIT_MARK, "agent-console: edit v1");
  assert.ok(!old.includes("can't parse"), "v1 собрана");
  const up = applyEditPatch(old);
  assert.equal(up.state, "updated");
  assert.equal(up.text, fresh, "обновлённая — та же, что новая");
});

// Случаи: что отвечает Telegram на вызов (метод, есть ли разметка) — текст ошибки или успех.
const ERR = { parse: "Bad Request: can't parse entities: Character '.' is reserved", noText: "Bad Request: there is no text in the message to edit", gone: "Bad Request: message to edit not found" };
const CASES = [
  { name: "текст", markdown: false, fail: {} },
  { name: "текст с разметкой", markdown: true, fail: {} },
  { name: "разметка не разобралась", markdown: true, fail: { "editMessageText:md": ERR.parse } },
  { name: "подпись файла", markdown: false, fail: { "editMessageText:plain": ERR.noText } },
  { name: "подпись с неразобранной разметкой", markdown: true, fail: { "editMessageText:md": ERR.noText, "editMessageText:plain": ERR.noText, "editMessageCaption:md": ERR.parse } },
  { name: "сообщения нет", markdown: true, fail: { "editMessageText:md": ERR.gone } },
  { name: "сообщения нет после отката разметки", markdown: true, fail: { "editMessageText:md": ERR.parse, "editMessageText:plain": ERR.gone } },
];

/** editOwnMessage на случае → { calls: [метод, md|plain], ok | error }. */
async function core({ markdown, fail }) {
  const calls = [];
  const call = async (method, payload) => {
    const key = `${method}:${payload.parse_mode ? "md" : "plain"}`;
    calls.push(key);
    if (fail[key]) throw new Error(`Telegram ${method} failed: ${fail[key]}`);
    return { message_id: payload.message_id };
  };
  try {
    await editOwnMessage(call, { chatId: "1", messageId: 5, text: "a.b", ...(markdown ? { parseMode: "MarkdownV2" } : {}) });
    return { calls, ok: true };
  } catch (error) { return { calls, error: /not found/.test(error.message) ? "gone" : error.message }; }
}

function editBranch(source) {
  const start = source.indexOf("      case 'edit_message': {");
  const end = source.indexOf("\n      default:", start);
  assert.ok(start > 0 && end > start, "ветка edit_message найдена");
  return source.slice(start, end);
}

/** Все случаи — одним запуском bun: ветка плагина с подставным bot.api. */
function plugin(source) {
  const harness = `
const CASES: any[] = ${JSON.stringify(CASES)}
let calls: string[] = []
let fail: Record<string, string> = {}
// Как grammy: «Call to 'метод' failed! (400: описание)».
const answer = (method: string, mode: string | undefined, id: number) => {
  const key = method + ':' + (mode ? 'md' : 'plain')
  calls.push(key)
  if (fail[key]) throw new Error("Call to '" + method + "' failed! (400: " + fail[key] + ')')
  return { message_id: id }
}
const bot = { api: {
  editMessageText: async (_c: string, id: number, _t: string, o?: any) => answer('editMessageText', o?.parse_mode, id),
  editMessageCaption: async (_c: string, id: number, o: any) => answer('editMessageCaption', o?.parse_mode, id),
} }
const assertAllowedChat = (_c: string) => {}
async function run(req: any) {
  const args = req.params.arguments
  switch (req.params.name) {
${editBranch(source)}
  }
}
const out: any[] = []
for (const c of CASES) {
  calls = []
  fail = c.fail
  try {
    const r: any = await run({ params: { name: 'edit_message', arguments: { chat_id: '1', message_id: '5', text: 'a.b', ...(c.markdown ? { format: 'markdownv2' } : {}) } } })
    out.push({ calls, ok: r.content[0].text === 'edited (id: 5)' })
  } catch (err) {
    const m = String((err as Error).message)
    out.push({ calls, error: /not found/.test(m) ? 'gone' : m })
  }
}
console.log(JSON.stringify(out))
`;
  const dir = mkdtempSync(join(tmpdir(), "plugin-edit-"));
  try {
    const file = join(dir, "h.ts");
    writeFileSync(file, harness);
    const r = spawnSync(BUN, ["run", file], { windowsHide: true, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split("\n").at(-1));
  } finally { removeTestDir(dir); }
}

const normalize = (r) => ({ calls: r.calls, outcome: r.ok ? "ok" : r.error === "gone" ? "gone" : "other error" });

test("плагин после правки правит как editOwnMessage: те же вызовы и тот же исход", { skip: pluginSkip({ bun: true }), timeout: 120_000 }, async () => {
  const patched = applyEditPatch(readFileSync(PLUGIN_SERVER, "utf8"));
  assert.ok(["patched", "updated", "already"].includes(patched.state), patched.state);
  const got = plugin(patched.text.replaceAll("\r\n", "\n"));
  for (const [i, c] of CASES.entries()) {
    const expected = normalize(await core(c));
    assert.deepEqual(normalize(got[i]), expected, c.name);
    assert.notEqual(expected.outcome, "other error", c.name);
  }
  // Ожидаемое поведение само по себе, чтобы совпадение двух ошибок не прошло.
  assert.deepEqual(normalize(got[2]).calls, ["editMessageText:md", "editMessageText:plain"]);
  assert.deepEqual(normalize(got[4]).calls.at(-1), "editMessageCaption:plain");
});
