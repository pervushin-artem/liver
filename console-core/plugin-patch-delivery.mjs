// Правка инструмента reply в server.ts Telegram-плагина Claude: исход отправки по общему правилу
// ядра (telegram-delivery.mjs, вшивается текстом). Видео и альбом уходят другим видом, только
// когда Telegram не принял сам файл, а оборвавшийся ответ говорит агенту, что уже в чате (корень
// правок — console-core/plugin-reply-patch.mjs; карта модулей — docs/ЧАТЫ.md, «Код правки плагина»).

import { applyEdits } from "./plugin-patch-edits.mjs";
import { applyEmbeddedBlock, moduleText } from "./plugin-patch-embed.mjs";
import { ALBUM_MARK } from "./plugin-patch-media.mjs";
import { availableLanguages, translator } from "./i18n.mjs";

export const DELIVERY_MARK = "agent-console: delivery v1";
const BEGIN = `// ${DELIVERY_MARK} begin`;
const END = `// ${DELIVERY_MARK} end\n`;
const ANCHOR = "const MAX_CHUNK_LIMIT = 4096\n";
const TEXT_KEYS = ["telegram.reply_partial", "telegram.reply_unconfirmed", "telegram.reply_reason"];

function deliveryBlock() {
  const dictionary = Object.fromEntries(availableLanguages().map(({ id }) => {
    const t = translator(id);
    return [id, Object.fromEntries(TEXT_KEYS.map((key) => [key, t(key)]))];
  }));
  return [
    `${BEGIN} (agent-console/console-core/plugin-reply-patch.mjs)`,
    "const agentConsoleDelivery: any = (() => {",
    moduleText("telegram-delivery.mjs"),
    `const dictionary: any = ${JSON.stringify(dictionary)}`,
    "const t = (key: string, params: any = {}): string => String((dictionary[process.env.AGENT_CONSOLE_LANG ?? ''] ?? dictionary.en)[key]).replace(/\\{(\\w+)\\}/g, (m, k) => (k in params ? String(params[k]) : m))",
    "return { telegramFileRejected, leftInChat, failure: (sent: number[], error: any) => new Error(partialReplyText(t, [...sent, ...(error?.sentIds ?? [])], error)) }",
    "})()",
    END,
  ].join("\n");
}

// Якоря — из нетронутого плагина и правок видео (v6) и альбома: идёт после них.
const EDITS = [
  ["          const msg = err instanceof Error ? err.message : String(err)\n          throw new Error(\n            `reply failed after ${sentIds.length} of ${chunks.length} chunk(s) sent: ${msg}`,\n          )\n        }\n\n        // Files go as separate messages",
    "          throw agentConsoleDelivery.failure(sentIds, err)\n        }\n\n        // Files go as separate messages"],
  ["              process.stderr.write('telegram channel: sendVideo failed, sending as document: '",
    "              if (!agentConsoleDelivery.telegramFileRejected(err)) throw err\n              process.stderr.write('telegram channel: sendVideo failed, sending as document: '"],
  ["              if (!(err instanceof GrammyError)) throw err\n              process.stderr.write('telegram channel: sendMediaGroup",
    "              if (!agentConsoleDelivery.telegramFileRejected(err)) throw err\n              process.stderr.write('telegram channel: sendMediaGroup"],
  ["                try { await bot.api.deleteMessage(chat_id, v.message_id) } catch (err) { process.stderr.write(",
    "                let left = false\n                try { await bot.api.deleteMessage(chat_id, v.message_id) } catch (err) { left = true; process.stderr.write("],
  ["                v = await sendOnce()\n                if (broken(v))",
    "                try { v = await sendOnce() } catch (err) { throw left ? agentConsoleDelivery.leftInChat(err, [v.message_id]) : err }\n                if (broken(v))"],
  [`        // ${ALBUM_MARK} (`, `        try { // файлы: сбой на любом — с тем, что уже ушло\n        // ${ALBUM_MARK} (`],
  ["        const result =\n          sentIds.length === 1\n",
    "        } catch (err) {\n          throw agentConsoleDelivery.failure(sentIds, err)\n        }\n\n        const result =\n          sentIds.length === 1\n"],
];

/** Исход отправки. Все якоря или ничего; прежний текст модуля заменяется нынешним. */
export function applyDeliveryPatch(source) {
  return applyEmbeddedBlock(source, {
    begin: BEGIN, end: END, block: deliveryBlock(), placed: EDITS.map(([, to]) => to),
    install: (block) => applyEdits(source, [...EDITS, [ANCHOR, block + ANCHOR]]),
  });
}
