// Правки server.ts Telegram-плагина Claude, которые вшивают модуль ядра текстом: содержимое
// сообщения (telegram-content.mjs) и деление исходящего текста (telegram-text.mjs); сам приём
// (applyEmbeddedBlock) — и для plugin-patch-delivery.mjs. Вставка сверяется по содержимому
// (корень правок — console-core/plugin-reply-patch.mjs; карта модулей — docs/ЧАТЫ.md, «Код
// правки плагина»).

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { applyEdits, eolOf } from "./plugin-patch-edits.mjs";

/** Модуль ядра текстом для вставки: без export. import или export другого вида плагин не соберёт — отказ. */
export function moduleText(name) {
  const code = readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), "utf8")
    .replaceAll("\r\n", "\n").replace(/^export /gm, "").trimEnd();
  if (/^\s*(import|export)\b/m.test(code)) throw new Error(`${name} нельзя вставить в плагин: в нём import или export`);
  return code;
}

/**
 * Вставка, которая сверяется по содержимому: блок между begin и end заменяется нынешним, если
 * его текст изменился. placed — строки остальных правок этой вставки: нет хотя бы одной — файл
 * не трогается. install(block) — первая установка: новый текст или null (нет якоря).
 */
export function applyEmbeddedBlock(source, { begin, end, block, placed, install }) {
  const native = (text) => text.replaceAll("\n", eolOf(source));
  const from = source.indexOf(begin);
  if (from < 0) {
    const text = install(block);
    return text === null ? { text: source, state: "no-anchor" } : { text, state: "patched" };
  }
  const endMark = native(end);
  const to = source.indexOf(endMark, from);
  if (to < 0 || !placed.every((part) => source.split(native(part)).length === 2)) return { text: source, state: "no-anchor" };
  const text = source.slice(0, from) + native(block) + source.slice(to + endMark.length);
  return { text, state: text === source ? "already" : "updated" };
}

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
  return [
    `${INBOUND_BEGIN} (agent-console/console-core/plugin-reply-patch.mjs)`,
    "const agentConsoleInbound: any = (() => {",
    moduleText("telegram-content.mjs"),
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
  return applyEmbeddedBlock(source, {
    begin: INBOUND_BEGIN, end: INBOUND_END, block: inboundBlock(), placed: INBOUND_EDITS.map(([, to]) => to),
    install: (block) => applyEdits(source, [...INBOUND_EDITS, [INBOUND_ANCHOR, block + INBOUND_ANCHOR]]),
  });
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
  return [`const ${name}: any = (() => {`, moduleText("telegram-text.mjs"), "return { chunkText, clipText }", "})()"].join("\n");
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
  return applyEmbeddedBlock(source, {
    begin: TEXT_SPLIT_BEGIN, end: TEXT_SPLIT_END, block: textSplitBlock(), placed: [CHUNK_CALL_TO],
    install: (block) => {
      // Тело chunk() плагина заменяется целиком — от заголовка до его «}».
      const native = (text) => text.replaceAll("\n", eolOf(source));
      const head = native(PLUGIN_CHUNK_HEAD);
      const from = source.indexOf(head);
      const close = native("\n}\n");
      const to = from < 0 ? -1 : source.indexOf(close, from);
      if (to < 0 || source.indexOf(head, from + 1) >= 0) return null;
      return applyEdits(source, [[source.slice(from, to + close.length).replaceAll("\r\n", "\n"), block], [CHUNK_CALL_FROM, CHUNK_CALL_TO]]);
    },
  });
}
