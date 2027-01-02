// Запрос разрешения в Telegram-плагине (console-core/plugin-reply-patch.mjs, вставка
// permission): на языке панели, с описанием; нет ответа за срок — запрос закрывается сам,
// агент не стоит часами; прежние версии вставки заменяются новой.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { translator } from "../console-core/i18n.mjs";
import { serviceText } from "../console-core/service-text.mjs";
import { PERMISSION_MARK, PERMISSION_OLD, applyPermissionPatch, permissionDictionary } from "../console-core/plugin-patch-permission.mjs";
import { BUN, bunSkip } from "./helpers/plugin.mjs";

// Те же строки-якоря, что в server.ts плагина, вокруг заглушек bot, mcp и InlineKeyboard.
const SYNTHETIC = [
  "const pendingPermissions = new Map<string, { tool_name: string; description: string; input_preview: string }>()",
  "const notes: unknown[] = []",
  "const sent: unknown[] = []",
  "const edits: unknown[] = []",
  "const mcp = { notification: async (n: unknown) => { notes.push(n) } }",
  "const bot = { api: { sendMessage: async (c: string, t: string, o: unknown) => { sent.push([c, t, o]); return { message_id: 7 } }, editMessageText: async (c: string, i: number, t: string) => { edits.push([c, i, t]) } } }",
  "class InlineKeyboard { rows: string[] = []; text(label: string, _data: string) { this.rows.push(label); return this } }",
  "function onRequest(request_id: string, tool_name: string, description: string, input_preview: string) {",
  "    pendingPermissions.set(request_id, { tool_name, description, input_preview })",
  "    const text = `🔐 Permission: ${tool_name}`",
  "    const keyboard = new InlineKeyboard()",
  "      .text('See more', `perm:more:${request_id}`)",
  "      .text('✅ Allow', `perm:allow:${request_id}`)",
  "      .text('❌ Deny', `perm:deny:${request_id}`)",
  "    for (const chat_id of ['42']) {",
  "      void bot.api.sendMessage(chat_id, text, { reply_markup: keyboard }).catch(e => {",
  "      })",
  "    }",
  "}",
  "async function onMore(request_id: string, ctx: { answerCallbackQuery: (o: unknown) => Promise<void>, editMessageText: (t: string, o: unknown) => Promise<void> }) {",
  "    const details = pendingPermissions.get(request_id)",
  "    if (!details) {",
  "      await ctx.answerCallbackQuery({ text: 'Details no longer available.' }).catch(() => {})",
  "      return",
  "    }",
  "    const { tool_name, description, input_preview } = details",
  "    const prettyInput = input_preview",
  "    const expanded =",
  "      `🔐 Permission: ${tool_name}\\n\\n` +",
  "      `tool_name: ${tool_name}\\n` +",
  "      `description: ${description}\\n` +",
  "      `input_preview:\\n${prettyInput}`",
  "    const keyboard = new InlineKeyboard()",
  "      .text('✅ Allow', `perm:allow:${request_id}`)",
  "      .text('❌ Deny', `perm:deny:${request_id}`)",
  "    await ctx.editMessageText(expanded, { reply_markup: keyboard }).catch(() => {})",
  "}",
  "function labelFor(behavior: string) {",
  "  const label = behavior === 'allow' ? '✅ Allowed' : '❌ Denied'",
  "  return label",
  "}",
  "function onText(message: string) {",
  "  const permMatch = /^(yes|no) ([a-km-z]{5})$/.exec(message)",
  "  if (permMatch) {",
  "    notes.push({ text: permMatch[1] })",
  "  }",
  "}",
  "",
].join("\n");

/** Старая версия вставки — её правки вперёд, как их ставил прежний код. */
function oldVersion(source, edits) {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  let out = source;
  for (const [from, to] of typeof edits === "function" ? edits(source) : edits) {
    assert.equal(out.split(from.replaceAll("\n", eol)).length, 2, "якорь старой версии один");
    out = out.replace(from.replaceAll("\n", eol), () => to.replaceAll("\n", eol));
  }
  return out;
}

const PLUGIN_ENGLISH = /Permission:|'See more'|'✅ Allow'|'❌ Deny'|'✅ Allowed'|'❌ Denied'|`tool_name: |Details no longer/;

test("словарь — из locales: русский и английский, все ключи", () => {
  const d = permissionDictionary();
  assert.ok(d.ru && d.en);
  assert.deepEqual(Object.keys(d.ru), Object.keys(d.en));
  assert.equal(d.ru.allow, translator("ru")("permission.allow"));
  assert.equal(d.en.allow, translator("en")("permission.allow"));
  for (const lang of ["ru", "en"]) for (const [k, v] of Object.entries(d[lang])) assert.notEqual(v, `permission.${k}`, `${lang}: нет перевода ${k}`);
});

test("вставка одна, тексты — из словаря, повтор ничего не меняет, CRLF сохраняется, без любого якоря — не трогается", () => {
  for (const source of [SYNTHETIC, SYNTHETIC.replaceAll("\n", "\r\n")]) {
    const first = applyPermissionPatch(source);
    assert.equal(first.state, "patched");
    assert.match(first.text, /AGENT_CONSOLE_PERMISSION_TIMEOUT_MS/);
    assert.match(first.text, /AGENT_CONSOLE_LANG/);
    assert.doesNotMatch(first.text, PLUGIN_ENGLISH, "надписи плагина заменены словарём");
    if (source.includes("\r\n")) assert.ok(!/[^\r]\n/.test(first.text), "нет одиночных \\n");
    assert.deepEqual(applyPermissionPatch(first.text), { text: first.text, state: "already" });
    assert.equal(first.text.split(PERMISSION_MARK).length, 2);
  }
  for (const line of ["const pendingPermissions = ", "    pendingPermissions.set(", "      void bot.api.sendMessage(", "  if (permMatch) {", "    const text = `", "      .text('See more'", "  const label = ", "      `tool_name: "]) {
    const source = SYNTHETIC.replace(line, "  //");
    assert.deepEqual(applyPermissionPatch(source), { text: source, state: "no-anchor" }, `без якоря ${line}`);
  }
});

test("заголовок вопроса — с пометкой панели на каждом языке, остальные надписи — как в словаре", () => {
  const d = permissionDictionary();
  for (const lang of Object.keys(d)) {
    const t = translator(lang);
    assert.equal(d[lang].title, `${t("panel.service_prefix")} ${t("permission.title")}`, lang);
    assert.equal(d[lang].allow, t("permission.allow"), lang);
  }
});

test("вставка v4 со словарём без пометки обновляется до нынешней", () => {
  for (const source of [SYNTHETIC, SYNTHETIC.replaceAll("\n", "\r\n")]) {
    const fresh = applyPermissionPatch(source).text;
    let v4 = fresh.replace(PERMISSION_MARK, "agent-console: permission v4");
    for (const lang of ["ru", "en"]) {
      const t = translator(lang);
      v4 = v4.replace(JSON.stringify(serviceText(t("permission.title"), t)), JSON.stringify(t("permission.title")));
    }
    assert.notEqual(v4, fresh);
    const r = applyPermissionPatch(v4);
    assert.equal(r.state, "updated");
    assert.equal(r.text, fresh);
  }
});

test("вставка v5 с прежними функциями вопроса обновляется до нынешней: обрезка — копией ядра", () => {
  for (const source of [SYNTHETIC, SYNTHETIC.replaceAll("\n", "\r\n")]) {
    const eol = source.includes("\r\n") ? "\r\n" : "\n";
    const fresh = applyPermissionPatch(source).text;
    const start = fresh.indexOf("const agentConsoleDescribe = ");
    const end = fresh.indexOf(`${eol}}${eol}`, fresh.indexOf("const agentConsolePermText = ")) + eol.length * 2 + 1;
    // Функции вопроса v5: своя обрезка внутри describePermission, вызов без clip.
    const oldSummary = [
      "const agentConsoleDescribe = function describePermission(toolName, inputPreview, dirs, t) {",
      "  const text = (v, n) => { const s = String(v ?? \"\"); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };",
      "  return { action: text(toolName, 10), reason: '' };",
      "}",
      "const agentConsolePermDirs = [process.env.AGENT_PROJECT_DIR, process.env.AGENT_PROJECT_DATA_DIR].filter(Boolean) as string[]",
      "const agentConsolePermText = (tool_name: string, input_preview: string): string => {",
      "  const s = agentConsoleDescribe(tool_name, input_preview, agentConsolePermDirs, agentConsolePermT)",
      "  return s.action",
      "}",
      "",
    ].join(eol);
    const v5 = (fresh.slice(0, start) + oldSummary + fresh.slice(end)).replace(PERMISSION_MARK, "agent-console: permission v5");
    assert.doesNotMatch(v5, /agentConsolePermClip/);
    const r = applyPermissionPatch(v5);
    assert.equal(r.state, "updated");
    assert.equal(r.text, fresh, "как будто ставили на чистый плагин");
    assert.equal(applyPermissionPatch(r.text).state, "already");
    // Две вставки функций вопроса — не понять, какую менять: файл не трогается.
    const twice = v5.replace("const agentConsolePermDirs", `${oldSummary}const agentConsolePermDirs`);
    assert.deepEqual(applyPermissionPatch(twice), { text: twice, state: "no-anchor" });
  }
});

test("нынешняя вставка с устаревшей копией ядра обновляется; CRLF в функции из v4 в файле с LF — не помеха", () => {
  const fresh = applyPermissionPatch(SYNTHETIC).text;
  const stale = fresh.replace("return { chunkText, clipText }", "return { chunkText, clipText, old: 1 }");
  assert.notEqual(stale, fresh);
  assert.deepEqual(applyPermissionPatch(stale), { text: fresh, state: "updated" }, "одна копия ядра в плагине");
  assert.deepEqual(applyPermissionPatch(fresh), { text: fresh, state: "already" });
  // v5 в файле с LF, а describePermission вшит с CRLF (выписка на Windows).
  const start = fresh.indexOf("const agentConsoleDescribe = ");
  const dirs = fresh.indexOf("const agentConsolePermDirs", start);
  const v5 = (fresh.slice(0, start) + fresh.slice(start, dirs).replaceAll("\n", "\r\n") + fresh.slice(dirs)).replace(PERMISSION_MARK, "agent-console: permission v5");
  assert.ok(v5.includes("\r\n") && /[^\r]\n/.test(v5));
  // Файл считается CRLF (в нём есть \r\n) — главное, что вопрос находится и обновляется.
  const r = applyPermissionPatch(v5);
  assert.equal(r.state, "updated");
  assert.equal(r.text.split("const agentConsoleDescribe = ").length, 2);
  assert.match(r.text, /agentConsolePermClip\.clipText/);
});

test("прежние версии вставки заменяются новой, а не ставятся поверх", () => {
  for (const source of [SYNTHETIC, SYNTHETIC.replaceAll("\n", "\r\n")]) {
    const fresh = applyPermissionPatch(source).text;
    for (const [mark, edits] of PERMISSION_OLD) {
      const old = oldVersion(source, edits);
      assert.ok(old.includes(mark), mark);
      const r = applyPermissionPatch(old);
      assert.equal(r.state, "updated", mark);
      assert.equal(r.text, fresh, `${mark}: как будто ставили на чистый плагин`);
    }
  }
});

const bun = BUN;

function runPlugin(dir, lang) {
  const script = join(dir, `server-${lang ?? "none"}.ts`);
  writeFileSync(script, `${applyPermissionPatch(SYNTHETIC).text}
onRequest('abcde', 'Grep', 'A powerful search tool built on ripgrep', '{"pattern":"TODO","path":"C:/elsewhere/src"}')
onRequest('fghij', 'Bash', 'd', '{}')
onText('yes fghij')
const more: unknown[] = []
await onMore('abcde', { answerCallbackQuery: async (o) => { more.push(o) }, editMessageText: async (t, o) => { more.push(t, o) } })
await new Promise((r) => setTimeout(r, 300))
await onMore('abcde', { answerCallbackQuery: async (o) => { more.push(o) }, editMessageText: async (t) => { more.push(t) } })
console.log(JSON.stringify({ notes, sent, edits, more, label: labelFor('allow'), left: [...pendingPermissions.keys()] }))
`);
  const env = { ...process.env, AGENT_CONSOLE_PERMISSION_TIMEOUT_MS: "50", AGENT_PROJECT_DIR: "C:/proj" };
  delete env.AGENT_PROJECT_DATA_DIR;
  delete env.AGENT_CONSOLE_LANG;
  if (lang) env.AGENT_CONSOLE_LANG = lang;
  return JSON.parse(execFileSync(bun, [script], { windowsHide: true, env, encoding: "utf8" }));
}

test("язык панели в каждой надписи; без ответа запрос закрывается сам; ответ текстом снимает срок", { skip: bunSkip() }, () => {
  const dir = mkdtempSync(join(tmpdir(), "plugin-perm-"));
  try {
    for (const [lang, expect] of [["ru", "ru"], ["en", "en"], [null, "en"], ["xx", "en"]]) {
      const t = translator(expect);
      const out = runPlugin(dir, lang);
      // Что и почему — словами, без английского описания инструмента (владелец, 04.12.2026).
      // Вопрос пишет панель, а не агент: заголовок — с пометкой панели.
      const head = [serviceText(t("permission.title"), t),
        t("permission.action", { action: t("permission.do_grep", { pattern: "TODO", path: "C:/elsewhere/src" }) }),
        t("permission.reason", { reason: t("permission.why_outside", { path: "C:/elsewhere/src", dir: "C:/proj" }) }),
        t("permission.tool_line", { tool: "Grep" })].join("\n");
      assert.equal(out.sent[0][1], `${head}\n\n${t("permission.no_answer_hint", { minutes: 1 })}`, `${lang}: вопрос`);
      assert.doesNotMatch(out.sent[0][1], /ripgrep/);
      assert.deepEqual(out.sent[0][2].reply_markup.rows, [t("permission.more"), t("permission.allow"), t("permission.deny")]);
      assert.equal(out.more[0], `${head}\n\n${t("permission.params")}:\n${JSON.stringify({ pattern: "TODO", path: "C:/elsewhere/src" })}`);
      assert.deepEqual(out.more[1].reply_markup.rows, [t("permission.allow"), t("permission.deny")]);
      assert.deepEqual(out.more[2], { text: t("permission.closed") });
      assert.equal(out.label, t("permission.allowed"));
      assert.deepEqual(out.notes, [
        { text: "yes" },
        { method: "notifications/claude/channel/permission", params: { request_id: "abcde", behavior: "deny" } },
      ], "закрыт только неотвеченный запрос");
      assert.equal(out.edits.length, 1);
      assert.deepEqual(out.edits[0], ["42", 7, `${head}\n\n${t("permission.timeout_note", { minutes: 1 })}`]);
      assert.deepEqual(out.left, []);
    }
    assert.match(translator("ru")("permission.timeout_note", { minutes: 1 }), /нет ответа оператора/);
  } finally { removeTestDir(dir); }
});
