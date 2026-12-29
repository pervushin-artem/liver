// Правки server.ts Telegram-плагина Claude, которые вшивают модуль ядра текстом: содержимое
// сообщения (telegram-content.mjs) и деление исходящего текста (telegram-text.mjs). Вставка
// сверяется по содержимому (корень правок — console-core/plugin-reply-patch.mjs;
// карта модулей — docs/ЧАТЫ.md, «Код правки плагина»).

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Содержимое сообщения (30.11.2026). Плагин отдавал сессии голый текст: вшитые ссылки
// терялись, а опрос и прочие виды без своего обработчика пропадали молча. Правка
// вставляет в server.ts ЦЕЛИКОМ telegram-content.mjs — тот же код, что у роутера и
// Codex, — и общий обработчик после всех обработчиков плагина. Он идёт через тот же
// handleInbound, то есть через ту же проверку доступа. Вставка сверяется по содержимому:
// модуль изменился — при следующем запуске агента он заменится. Заодно safeName плагина
// обезвреживает кавычку, а тип файла (его задаёт отправитель) проходит через safeName.
export const INBOUND_MARK = "agent-console: inbound";
const INBOUND_BEGIN = `// ${INBOUND_MARK} begin`;
const INBOUND_END = `// ${INBOUND_MARK} end\n`;
const INBOUND_ANCHOR = "type AttachmentMeta = {\n";
const INBOUND_EDITS = [
  ["      content: text,\n", "      content: agentConsoleInbound.pluginContent(ctx.message, text),\n"],
  ["  return s?.replace(/[<>\\[\\]\\r\\n;]/g, '_')\n", "  return s?.replace(/[\"<>\\[\\]\\r\\n;]/g, '_')\n"],
  ["{ attachment_mime: attachment.mime }", "{ attachment_mime: safeName(attachment.mime) }"],
];

export function inboundBlock() {
  const code = readFileSync(fileURLToPath(new URL("./telegram-content.mjs", import.meta.url)), "utf8")
    .replaceAll("\r\n", "\n").replace(/^export /gm, "").trimEnd();
  return [
    `${INBOUND_BEGIN} (agent-console/console-core/plugin-reply-patch.mjs)`,
    "const agentConsoleInbound: any = (() => {",
    code,
    "return { describeMessage, pluginContent }",
    "})()",
    "",
    "bot.on('message', async ctx => {",
    "  const described = agentConsoleInbound.describeMessage(ctx.message)",
    "  if (described) await handleInbound(ctx, described.text, undefined, described.attachment)",
    "})",
    INBOUND_END,
  ].join("\n");
}

/** Содержимое сообщения. Все якоря или ничего; прежняя вставка заменяется нынешней. */
export function applyInboundPatch(source) {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const native = (s) => s.replaceAll("\n", eol);
  const once = (text, part) => text.split(part).length === 2;
  const block = native(inboundBlock());
  const begin = source.indexOf(INBOUND_BEGIN);
  if (begin >= 0) {
    const endMark = native(INBOUND_END);
    const end = source.indexOf(endMark, begin);
    if (end < 0 || !INBOUND_EDITS.every(([, to]) => once(source, native(to)))) return { text: source, state: "no-anchor" };
    const text = source.slice(0, begin) + block + source.slice(end + endMark.length);
    return { text, state: text === source ? "already" : "updated" };
  }
  let out = source;
  for (const [from, to] of [...INBOUND_EDITS, [INBOUND_ANCHOR, inboundBlock() + INBOUND_ANCHOR]]) {
    const anchor = native(from);
    if (!once(out, anchor)) return { text: source, state: "no-anchor" };
    out = out.split(anchor).join(native(to));
  }
  return { text: out, state: "patched" };
}

// Деление и обрезка исходящего текста (28.12.2026). chunk() плагина резал длинный ответ ровно по
// пределу: эмодзи или флаг на границе рвался пополам, и Telegram отклонял часть или показывал
// «�». Правка вставляет в server.ts ЦЕЛИКОМ console-core/telegram-text.mjs — тот же код, что у
// роутера, моста Codex и секретаря, — и chunk() плагина зовёт его; с разметкой MarkdownV2
// разрез не отделяет «\» от знака. Вставка сверяется по содержимому, как inbound: модуль
// изменился — при следующем запуске агента она заменится.
export const TEXT_SPLIT_MARK = "agent-console: text split";
const TEXT_SPLIT_BEGIN = `// ${TEXT_SPLIT_MARK} begin`;
const TEXT_SPLIT_END = `// ${TEXT_SPLIT_MARK} end\n`;
const PLUGIN_CHUNK_HEAD = "function chunk(text: string, limit: number, mode: 'length' | 'newline'): string[] {\n";
const CHUNK_CALL_FROM = "        const chunks = chunk(text, limit, mode)\n";
const CHUNK_CALL_TO = "        const chunks = chunk(text, limit, mode, parseMode === 'MarkdownV2')\n";

/** Модуль ядра текстом, как выражение `const <name> = (() => { … })()` с chunkText и clipText. */
export function textModuleIife(name) {
  const code = readFileSync(fileURLToPath(new URL("./telegram-text.mjs", import.meta.url)), "utf8")
    .replaceAll("\r\n", "\n").replace(/^export /gm, "").trimEnd();
  // import или export другого вида плагин не соберёт — лучше отказ правки, чем лежащий плагин.
  if (/^\s*(import|export)\b/m.test(code)) throw new Error("telegram-text.mjs нельзя вставить в плагин: в нём import или export");
  return [`const ${name}: any = (() => {`, code, "return { chunkText, clipText }", "})()"].join("\n");
}

function textSplitBlock() {
  return [
    `${TEXT_SPLIT_BEGIN} (agent-console/console-core/plugin-reply-patch.mjs)`,
    textModuleIife("agentConsoleText"),
    "function chunk(text: string, limit: number, mode: 'length' | 'newline', markdownV2 = false): string[] {",
    "  return agentConsoleText.chunkText(text, limit, mode, { markdownV2 })",
    "}",
    TEXT_SPLIT_END,
  ].join("\n");
}

/** chunk() плагина — делением ядра. Все якоря или ничего; прежняя вставка заменяется нынешней. */
export function applyTextSplitPatch(source) {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const native = (text) => text.replaceAll("\n", eol);
  const once = (text, part) => text.split(part).length === 2;
  const block = native(textSplitBlock());
  const begin = source.indexOf(TEXT_SPLIT_BEGIN);
  if (begin >= 0) {
    const endMark = native(TEXT_SPLIT_END);
    const end = source.indexOf(endMark, begin);
    if (end < 0 || !once(source, native(CHUNK_CALL_TO))) return { text: source, state: "no-anchor" };
    const text = source.slice(0, begin) + block + source.slice(end + endMark.length);
    return { text, state: text === source ? "already" : "updated" };
  }
  const head = native(PLUGIN_CHUNK_HEAD);
  const close = native("\n}\n");
  const from = source.indexOf(head);
  const to = from < 0 ? -1 : source.indexOf(close, from);
  if (to < 0 || !once(source, head) || !once(source, native(CHUNK_CALL_FROM))) return { text: source, state: "no-anchor" };
  const text = source.slice(0, from) + block + source.slice(to + close.length);
  return { text: text.split(native(CHUNK_CALL_FROM)).join(native(CHUNK_CALL_TO)), state: "patched" };
}
