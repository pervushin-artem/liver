// Деление и обрезка исходящего текста Telegram (console-core/telegram-text.mjs): графема на
// границе части не рвётся, предел соблюдён, экранирование MarkdownV2 не отделяется от знака.
// Каждый отправитель делит этим модулем, плагин Telegram — его копией из вставки, и копия
// ведёт себя так же, как ядро, на том же наборе текстов.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  TELEGRAM_CAPTION_LIMIT, TELEGRAM_TEXT_LIMIT, chunkText, clipText,
} from "../console-core/telegram-text.mjs";
import { TEXT_SPLIT_MARK, applyTextSplitPatch, textModuleIife } from "../console-core/plugin-patch-embed.mjs";
import { applyPermissionPatch } from "../console-core/plugin-patch-permission.mjs";
import { Secretary } from "../secretary-bridge/bridge.mjs";
import { DEFAULT_CONFIG } from "../secretary-bridge/schedule.mjs";
import { BUN, bunSkip } from "./helpers/plugin.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
/** Границы графем всего текста — эталон, размеченный целиком, а не окном. */
const boundaries = (text) => new Set([...segmenter.segment(text)].map((s) => s.index).concat(text.length));
const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

const SAMPLES = {
  emoji: "😀",
  skin: "👍🏽",
  flag: "🇺🇸",
  flags: "🇺🇸🇩🇪🇫🇷",
  family: "👨‍👩‍👧‍👦",
  rainbow: "🏳️‍🌈",
  keycap: "1️⃣",
  combining: "e\u0301\u0302",
  zalgo: "a\u0300\u0301\u0302\u0303\u0304",
  hangul: "\u1100\u1161\u11a8",
  devanagari: "क्षि",
  crlf: "\r\n",
};

/**
 * Где части стоят в исходном тексте: части идут подряд, между ними — только отброшенные
 * переводы строк. Возвращает смещения разрезов или бросает, если текст потерян или искажён.
 */
function cutOffsets(text, parts) {
  const cuts = [];
  let at = 0;
  for (const [i, part] of parts.entries()) {
    if (i > 0) { cuts.push(at); while (text[at] === "\n" && !text.startsWith(part, at)) at++; }
    assert.ok(text.startsWith(part, at), `часть ${i} не на месте`);
    at += part.length;
  }
  assert.equal(at, text.length, "текст дошёл целиком");
  return cuts;
}

/** Части в пределе, без половин пар и разрезаны по границам графем (если графема влезает). */
function assertGoodSplit(text, limit, mode, options = {}) {
  const parts = chunkText(text, limit, mode, options);
  const bounds = boundaries(text);
  const graphemeOf = (at) => [...segmenter.segment(text)].find((s) => s.index <= at && at < s.index + s.segment.length);
  for (const part of parts) {
    assert.ok(part.length <= limit, `часть ${part.length} > ${limit}`);
    assert.doesNotMatch(part, loneSurrogate, "половина пары суррогатов");
  }
  for (const cut of cutOffsets(text, parts)) {
    const g = graphemeOf(cut);
    if (g && g.segment.length <= limit) assert.ok(bounds.has(cut), `разрез ${cut} внутри графемы ${JSON.stringify(g.segment)} (предел ${limit}, ${mode})`);
    if (options.markdownV2) {
      let n = 0;
      while (text[cut - 1 - n] === "\\") n++;
      assert.equal(n % 2, 0, `разрез ${cut} отделил «\\» от знака`);
    }
  }
  return parts;
}

test("пределы — Bot API: текст 4096, подпись 1024 (UTF-16)", () => {
  assert.equal(TELEGRAM_TEXT_LIMIT, 4096);
  assert.equal(TELEGRAM_CAPTION_LIMIT, 1024);
  assert.equal("😀".length, 2, "длина строки JS — единицы UTF-16, как у сущностей Telegram");
});

test("эмодзи, флаги, семьи через ZWJ и диакритика на границе части — целыми", () => {
  for (const [name, sample] of Object.entries(SAMPLES)) {
    for (const limit of [16, 64, TELEGRAM_TEXT_LIMIT]) {
      // Графема сдвигается через границу части по одной единице.
      for (let shift = 0; shift <= sample.length + 1; shift++) {
        const text = "a".repeat(limit - shift) + sample + "b".repeat(7) + sample.repeat(3);
        for (const mode of ["length", "newline"]) assertGoodSplit(text, limit, mode);
      }
      // Целая строка одних графем и текст со словами.
      for (const mode of ["length", "newline"]) {
        assertGoodSplit(sample.repeat(Math.ceil((limit * 3) / sample.length)), limit, mode);
        assertGoodSplit(`${"слово ".repeat(limit / 4)}${sample} ${sample}`.repeat(3), limit, mode);
      }
    }
  }
});

test("графема длиннее предела режется по кодовым точкам, пара суррогатов — никогда", () => {
  const family = SAMPLES.family; // 11 единиц
  for (const limit of [2, 3, 5, 7]) {
    const parts = chunkText(family.repeat(3), limit, "length");
    assert.equal(parts.join(""), family.repeat(3));
    for (const part of parts) { assert.ok(part.length <= limit); assert.doesNotMatch(part, loneSurrogate); }
  }
  // Предел 1: пару не разделить — часть в 2 единицы, и текст всё равно доходит.
  assert.deepEqual(chunkText("😀😀", 1, "length"), ["😀", "😀"]);
  // Негатив-контроль: прямой срез по пределу делит и пару, и графему.
  assert.match("a😀".slice(0, 2), loneSurrogate);
  assert.ok(!boundaries(SAMPLES.flags).has(2));
});

test("точно в пределе — одна часть, на единицу больше — две", () => {
  for (const limit of [TELEGRAM_TEXT_LIMIT, TELEGRAM_CAPTION_LIMIT, 1]) {
    assert.deepEqual(chunkText("x".repeat(limit), limit, "newline"), ["x".repeat(limit)]);
    assert.deepEqual(chunkText("x".repeat(limit + 1), limit, "length"), ["x".repeat(limit), "x"]);
  }
  // Эмодзи кончается ровно на пределе — остаётся в части; на единицу дальше — уходит в следующую.
  assert.deepEqual(chunkText(`${"a".repeat(4094)}😀b`, 4096, "length"), [`${"a".repeat(4094)}😀`, "b"]);
  assert.deepEqual(chunkText(`${"a".repeat(4095)}😀`, 4096, "length"), ["a".repeat(4095), "😀"]);
  assert.deepEqual(chunkText("", 4096, "newline"), [""]);
});

test("длинная строка без пробелов и переводов строк — части по пределу", () => {
  const text = "ж".repeat(10_000);
  assert.deepEqual(chunkText(text, 4096, "newline").map((p) => p.length), [4096, 4096, 1808]);
  const emoji = "😀".repeat(5000); // 10 000 единиц
  const parts = assertGoodSplit(emoji, 4096, "newline");
  assert.deepEqual(parts.map((p) => p.length), [4096, 4096, 1808]);
});

test("режим newline — абзац, строка, пробел, как chunk() плагина; переводы строк в начале части отброшены", () => {
  assert.deepEqual(chunkText("abc def", 4, "newline"), ["abc", " def"]);
  assert.deepEqual(chunkText("aaaa\n\nbbbb", 6, "newline"), ["aaaa", "bbbb"]);
  assert.deepEqual(chunkText("aaaa\nbb\ncc", 8, "newline"), ["aaaa\nbb", "cc"]);
  assert.deepEqual(chunkText("aaaa\n\nbbbb", 6, "length"), ["aaaa\n\n", "bbbb"]);
});

test("MarkdownV2: «\\» не отделяется от экранируемого знака; без разметки — режется как обычно", () => {
  const text = `${"a".repeat(4095)}\\.b`;
  assert.deepEqual(chunkText(text, 4096, "length", { markdownV2: true }), ["a".repeat(4095), "\\.b"]);
  assert.deepEqual(chunkText(text, 4096, "length"), [`${"a".repeat(4095)}\\`, ".b"], "негатив-контроль: без markdownV2 разрез тот же, что по пределу");
  // Пара «\\» — экранированная косая: резать после неё можно.
  assert.deepEqual(chunkText(`${"a".repeat(4094)}\\\\x`, 4096, "length", { markdownV2: true }), [`${"a".repeat(4094)}\\\\`, "x"]);
  for (const sample of Object.values(SAMPLES)) {
    for (let shift = 0; shift < 6; shift++) {
      assertGoodSplit(`${"\\_".repeat(30)}${"a".repeat(shift)}${sample}\\*${"\\\\".repeat(3)}`.repeat(4), 17, "length", { markdownV2: true });
    }
  }
});

test("clipText: не длиннее предела, графема и пара суррогатов целы, в конце — «…»", () => {
  assert.equal(clipText("короткий", 20), "короткий");
  assert.equal(clipText("abcdef", 4), "abc…");
  for (const [name, sample] of Object.entries(SAMPLES)) {
    for (let shift = 0; shift <= sample.length + 1; shift++) {
      const text = "a".repeat(50 - shift) + sample + "b".repeat(20);
      const out = clipText(text, 51);
      assert.ok(out.length <= 51, name);
      assert.ok(out.endsWith("…"), name);
      const kept = out.slice(0, -1);
      assert.ok(text.startsWith(kept) && boundaries(text).has(kept.length), `${name}/${shift}: обрезано внутри графемы`);
    }
  }
  assert.equal(clipText("ab😀", 3, ""), "ab", "без хвоста");
  assert.equal(clipText(undefined, 5), "");
});

// --- Отправители --------------------------------------------------------------------------

test("каждый отправитель делит общим chunkText ядра, своего деления нет ни у кого", () => {
  const senders = {
    "claude-router/router-reply.mjs": /chunkText\(text, limit, access\.chunkMode \?\? "length", \{ markdownV2: Boolean\(parseMode\) \}\)/,
    "claude-router/permission-relay.mjs": /chunkText\(visibleText\(/,
    "codex-bridge/telegram-outbound.mjs": /chunkText\(String\(text\), 3900, "newline", \{ markdownV2: options\.format === "markdownv2" \}\)/,
    "secretary-bridge/bridge.mjs": /chunkText\(String\(text\), TELEGRAM_TEXT_LIMIT, "newline"\)[\s\S]*chunkText\(String\(text\), TELEGRAM_TEXT_LIMIT, "newline"\)/,
    "console-core/owner-message.mjs": /chunkText\(text, TELEGRAM_TEXT_LIMIT, "newline"\)/,
  };
  for (const [file, use] of Object.entries(senders)) {
    const src = read(file);
    assert.match(src, /from "(\.\.\/console-core|\.)\/telegram-text\.mjs"/, `${file}: деление — из ядра`);
    assert.match(src, use, file);
    assert.doesNotMatch(src, /function (chunk|chunkText|splitParts|splitText)\(/, `${file}: своё деление`);
    assert.doesNotMatch(src, /\.slice\(at, at \+ /, `${file}: срез по пределу`);
  }
  assert.doesNotMatch(read("console-core/telegram-gate.mjs"), /chunkText/, "у правила доступа деления больше нет");
  assert.match(read("console-core/permission-summary.mjs"), /const text = \(v, n\) => clip\(/, "описание вопроса режет clipText");
  // Подписи: порог — из ядра.
  assert.match(read("claude-router/router-reply.mjs"), /text\.length <= TELEGRAM_CAPTION_LIMIT/);
  assert.match(read("codex-bridge/telegram-file-reply.mjs"), /requiredString\(args\.caption, "caption", TELEGRAM_CAPTION_LIMIT\)/);
  assert.match(read("codex-bridge/telegram-chat-tools.mjs"), /text\.length > TELEGRAM_CAPTION_LIMIT/);
});

test("секретарь: длинный ответ уходит частями по границам графем, номер — последней части", async () => {
  const dir = mkdtempSync(join(tmpdir(), "secretary-split-"));
  const realFetch = globalThis.fetch;
  const sent = [];
  // Сеть подменена: настоящий клиент Bot API, ответы — свои.
  let failAt = -1;
  let nextId = 0;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.business_connection_id && sent.filter((m) => m.business_connection_id).length === failAt) return new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request" }), { status: 400, headers: { "content-type": "application/json" } });
    sent.push({ method: String(url).split("/").pop(), ...body, id: ++nextId });
    return new Response(JSON.stringify({ ok: true, result: { message_id: nextId } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const secretary = new Secretary(dir, { token: "111:TEST", knowledgeDir: dir, operatorChatId: "555", businessOwnerUsername: "owner", maxParallel: 1, model: "x", schedule: { ...DEFAULT_CONFIG } }, () => {});
    const text = `${"я".repeat(4095)}${SAMPLES.family} конец`;
    assert.equal(await secretary.sendToOperator(text), 2);
    assert.deepEqual(sent.map((m) => m.text), ["я".repeat(4095), `${SAMPLES.family} конец`]);
    sent.length = 0;
    secretary.connections.set("77", "conn");
    assert.equal(await secretary.send("77", text), true);
    assert.deepEqual(sent.map((m) => [m.business_connection_id, m.text.length]), [["conn", 4095], ["conn", SAMPLES.family.length + 6]]);
    // Вторая часть не ушла: первая — в истории, оператор знает, сколько ушло.
    sent.length = 0;
    failAt = 1;
    assert.equal(await secretary.send("77", `${text}2`), false);
    failAt = -1;
    assert.equal(secretary.store.read("77").messages.at(-1).text, "я".repeat(4095));
    assert.ok(sent.some((m) => m.chat_id === "555" && /1 из 2/.test(m.text)), "оператор знает, сколько частей ушло");
    // Длинный черновик показан частями: «+» в ответ на ЛЮБУЮ его часть отправляет его.
    sent.length = 0;
    secretary.store.append("77", "them", "вопрос");
    await secretary.offerToOperator("77", "draft", text, text);
    const shown = sent.filter((m) => m.chat_id === "555");
    assert.ok(shown.length >= 2, "черновик длинный — показан частями");
    const firstId = shown[0].id;
    assert.equal(secretary.firstPartOf(nextId), firstId);
    sent.length = 0;
    await secretary.approveDraft({ message_id: nextId + 1, chat: { id: "555" }, text: "+", reply_to_message: { message_id: firstId } }, null);
    assert.ok(sent.some((m) => m.business_connection_id === "conn"), "черновик ушёл собеседнику по цитате первой части");
  } finally {
    globalThis.fetch = realFetch;
    removeTestDir(dir);
  }
});

// --- Плагин: копия из вставки ---------------------------------------------------------------

// chunk() и строка вызова — как в server.ts Telegram-плагина (0.0.7).
const PLUGIN_CHUNK = [
  "function chunk(text: string, limit: number, mode: 'length' | 'newline'): string[] {",
  "  if (text.length <= limit) return [text]",
  "  const out: string[] = []",
  "  let rest = text",
  "  while (rest.length > limit) {",
  "    let cut = limit",
  "    if (mode === 'newline') {",
  "      const para = rest.lastIndexOf('\\n\\n', limit)",
  "      const line = rest.lastIndexOf('\\n', limit)",
  "      const space = rest.lastIndexOf(' ', limit)",
  "      cut = para > limit / 2 ? para : line > limit / 2 ? line : space > 0 ? space : limit",
  "    }",
  "    out.push(rest.slice(0, cut))",
  "    rest = rest.slice(cut).replace(/^\\n+/, '')",
  "  }",
  "  if (rest) out.push(rest)",
  "  return out",
  "}",
  "",
].join("\n");
const SYNTHETIC = [
  "const before = 1", PLUGIN_CHUNK,
  "function reply(text: string, limit: number, mode: 'length' | 'newline', parseMode?: string) {",
  "        const chunks = chunk(text, limit, mode)",
  "  return chunks", "}", "",
].join("\n");

/** Вставка, исполненная как в плагине: типы сняты, chunk() и reply() из файла. */
function runPatched(source) {
  const begin = source.indexOf(`// ${TEXT_SPLIT_MARK} begin`);
  assert.ok(begin >= 0, "вставка на месте");
  return new Function(`${stripTypeScriptTypes(source.replaceAll("\r\n", "\n"))}\nreturn { chunk, reply };`)();
}

/** Набор текстов для сверки копии с ядром. */
function corpus() {
  const out = [];
  for (const sample of Object.values(SAMPLES)) {
    for (let shift = 0; shift < 12; shift++) out.push(`${"a".repeat(40 - shift)}${sample}${"b ".repeat(5)}\n\n${sample.repeat(9)}\\.\\${sample}`);
  }
  out.push("ж".repeat(9000), "слово ".repeat(2000), "😀".repeat(3000), `${"абзац ".repeat(300)}\n\n`.repeat(10), "");
  return out;
}

test("плагин: chunk() — копия деления ядра; на наборе текстов ведёт себя так же", () => {
  for (const source of [SYNTHETIC, SYNTHETIC.replaceAll("\n", "\r\n")]) {
    const patched = applyTextSplitPatch(source);
    assert.equal(patched.state, "patched");
    if (source.includes("\r\n")) assert.ok(!/[^\r]\n/.test(patched.text), "нет одиночных \\n");
    assert.deepEqual(applyTextSplitPatch(patched.text), { text: patched.text, state: "already" });
    assert.equal(patched.text.split("function chunk(").length, 2, "свой chunk() плагина заменён, а не оставлен рядом");
    const plugin = runPatched(patched.text);
    for (const text of corpus()) {
      for (const limit of [7, 40, 333, 4096]) {
        for (const mode of ["length", "newline"]) {
          assert.deepEqual(plugin.chunk(text, limit, mode), chunkText(text, limit, mode), `${limit}/${mode}`);
          assert.deepEqual(plugin.reply(text, limit, mode, "MarkdownV2"), chunkText(text, limit, mode, { markdownV2: true }), `${limit}/${mode}/MarkdownV2`);
          assert.deepEqual(plugin.reply(text, limit, mode, undefined), chunkText(text, limit, mode), `${limit}/${mode}/text`);
        }
      }
    }
  }
  // Негатив-контроль: исходный chunk() плагина рвёт эмодзи — сверка это видит.
  const original = new Function(`${stripTypeScriptTypes(PLUGIN_CHUNK)}\nreturn chunk;`)();
  assert.notDeepEqual(original("a😀", 2, "length"), chunkText("a😀", 2, "length"));
});

test("плагин: вставка обновляется по содержимому, без любого якоря файл не трогается", () => {
  const patched = applyTextSplitPatch(SYNTHETIC).text;
  const stale = patched.replace("return { chunkText, clipText }", "return { chunkText, clipText, old: 1 }");
  assert.deepEqual(applyTextSplitPatch(stale), { text: patched, state: "updated" }, "модуль изменился — вставка заменяется");
  for (const anchor of ["function chunk(text: string, limit: number, mode: 'length' | 'newline'): string[] {", "        const chunks = chunk(text, limit, mode)"]) {
    const source = SYNTHETIC.replace(anchor, "// нет");
    assert.deepEqual(applyTextSplitPatch(source), { text: source, state: "no-anchor" }, anchor);
    const twice = `${SYNTHETIC}${anchor}\n`;
    assert.deepEqual(applyTextSplitPatch(twice), { text: twice, state: "no-anchor" }, `${anchor} дважды`);
  }
  const broken = patched.replace("chunk(text, limit, mode, parseMode === 'MarkdownV2')", "chunk(text, limit, mode)");
  assert.equal(applyTextSplitPatch(broken).state, "no-anchor", "правка наполовину не считается установленной");
});

test("плагин: обрезка вопроса о разрешении — та же копия ядра, что и деление", () => {
  const code = textModuleIife("agentConsolePermClip");
  const lib = new Function(`${stripTypeScriptTypes(code)}\nreturn agentConsolePermClip;`)();
  for (const text of corpus()) for (const max of [1, 5, 41, 300]) assert.equal(lib.clipText(text, max), clipText(text, max));
  const source = [
    "const pendingPermissions = new Map<string, { tool_name: string; description: string; input_preview: string }>()",
    "    pendingPermissions.set(request_id, { tool_name, description, input_preview })",
    "      void bot.api.sendMessage(chat_id, text, { reply_markup: keyboard }).catch(e => {",
    "  if (permMatch) {",
    "    const text = `🔐 Permission: ${tool_name}`",
    "      .text('See more', `perm:more:${request_id}`)", "      .text('✅ Allow', `perm:allow:${request_id}`)", "      .text('❌ Deny', `perm:deny:${request_id}`)",
    "      .text('✅ Allow', `perm:allow:${request_id}`)", "      .text('❌ Deny', `perm:deny:${request_id}`)", "    await ctx.editMessageText(expanded",
    "      `🔐 Permission: ${tool_name}\\n\\n` +",
    "      `tool_name: ${tool_name}\\n` +", "      `description: ${description}\\n` +", "      `input_preview:\\n${prettyInput}`",
    "      await ctx.answerCallbackQuery({ text: 'Details no longer available.' }).catch(() => {})",
    "  const label = behavior === 'allow' ? '✅ Allowed' : '❌ Denied'", "",
  ].join("\n");
  const patched = applyPermissionPatch(source);
  assert.equal(patched.state, "patched");
  assert.ok(patched.text.includes(code), "в вопросе — текст модуля ядра");
  assert.match(patched.text, /agentConsoleDescribe\(tool_name, input_preview, agentConsolePermDirs, agentConsolePermT, agentConsolePermClip\.clipText\)/);
});

// Плагин исполняет вставку в bun (JavaScriptCore): Intl.Segmenter там свой, и копия должна
// делить так же, как ядро в Node.
test("плагин в bun: деление и обрезка копии — как у ядра", { skip: bunSkip() }, () => {
  const dir = mkdtempSync(join(tmpdir(), "text-split-bun-"));
  try {
    const patched = applyTextSplitPatch(SYNTHETIC).text;
    const cases = [];
    for (const text of corpus()) for (const limit of [4, 7, 40, 4096]) for (const mode of ["length", "newline"]) cases.push([text, limit, mode]);
    writeFileSync(join(dir, "cases.json"), JSON.stringify(cases));
    writeFileSync(join(dir, "run.ts"), `${patched}
const cases: [string, number, string][] = JSON.parse(await Bun.file(${JSON.stringify(join(dir, "cases.json"))}).text())
const out = cases.map(([t, l, m]) => [chunk(t, l, m as 'length'), reply(t, l, m as 'length', 'MarkdownV2'), agentConsoleText.clipText(t, l)])
await Bun.write(${JSON.stringify(join(dir, "out.json"))}, JSON.stringify(out))
`);
    execFileSync(BUN, [join(dir, "run.ts")], { stdio: "ignore", windowsHide: true, timeout: 60_000 });
    const out = JSON.parse(readFileSync(join(dir, "out.json"), "utf8"));
    cases.forEach(([text, limit, mode], i) => {
      assert.deepEqual(out[i], [chunkText(text, limit, mode), chunkText(text, limit, mode, { markdownV2: true }), clipText(text, limit)], `${i}: ${limit}/${mode}`);
    });
  } finally { removeTestDir(dir); }
});
