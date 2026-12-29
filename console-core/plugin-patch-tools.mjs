// Правки инструментов в server.ts Telegram-плагина Claude: переписка чата (chat_history),
// описания всегда перед агентом, правка подписи и снятие реакции, опрос (корень правок —
// console-core/plugin-reply-patch.mjs;
// карта модулей — docs/ЧАТЫ.md, «Код правки плагина»).

import { CHAT_HISTORY_DESCRIPTION, CHAT_HISTORY_PROPERTIES } from "./chat-log.mjs";
import { POLL_DESCRIPTION, POLL_PROPERTIES, STOP_POLL_DESCRIPTION } from "./telegram-poll.mjs";
import { applyEdits } from "./plugin-patch-edits.mjs";

// --- Переписка чата -------------------------------------------------------------
// Агент видит чат глазами человека (chat-log.mjs): всё, что плагин отправил, берётся из ответа
// Telegram, входящее — после проверки доступа. Модуль — тот же, что у роутера и моста Codex;
// путь к нему передаёт лаунчер (AGENT_CONSOLE_CHAT_LOG_MODULE), и копии в плагине нет. Нет
// модуля или он сломан — плагин работает как прежде, а инструмент честно отказывает.
// О chat_history говорят и указания сервера: они приходят и в продолженный разговор.
// Якоря — из исходного плагина, все или ничего; идёт после остальных правок.
export const CHATLOG_MARK = "agent-console: chat log v1";
const CHATLOG_EDITS = [
  ["let botUsername = ''\n", `let botUsername = ''
// ${CHATLOG_MARK} (agent-console/console-core/plugin-reply-patch.mjs)
const agentConsoleChat: any = await (async () => {
  const file = process.env.AGENT_CONSOLE_CHAT_LOG_MODULE
  if (!file) return undefined
  try {
    const { pathToFileURL } = await import('node:url')
    const mod = await import(pathToFileURL(file).href)
    const note = (m: string) => process.stderr.write('telegram channel: ' + m + '\\n')
    const known = (id: string) => { try { assertAllowedChat(id); return true } catch { return false } }
    return mod.createChatLog({ fileFor: (id: string) => (known(id) ? mod.chatLogFile(STATE_DIR, id) : null), log: note })
  } catch (err) {
    process.stderr.write('telegram channel: chat log is off: ' + err + '\\n')
    return undefined
  }
})()
bot.api.config.use(async (prev, method, payload, signal) => {
  const res = await prev(method, payload, signal)
  if (res.ok) agentConsoleChat?.called(method, payload, res.result)
  return res
})
bot.on('edited_message', ctx => { agentConsoleChat?.edited(ctx.editedMessage) })
bot.on('message_reaction', ctx => { agentConsoleChat?.reacted(ctx.messageReaction) })
`],
  ["  const msgId = ctx.message?.message_id\n", "  const msgId = ctx.message?.message_id\n  const agentConsoleReactions = agentConsoleChat?.received(ctx.message)\n"],
  ["  // image_path goes in meta only", "  if (msgId != null) agentConsoleChat?.heard(chat_id, msgId, text)\n\n  // image_path goes in meta only"],
  ["        return { content: [{ type: 'text', text: result }] }\n", `        const agentConsoleReceipt = agentConsoleChat?.receipt(chat_id, sentIds)
        return { content: [{ type: 'text', text: agentConsoleReceipt ? result + '\\n' + agentConsoleReceipt : result }] }
`],
  ["        ts: new Date((ctx.message?.date ?? 0) * 1000).toISOString(),\n", "        ts: new Date((ctx.message?.date ?? 0) * 1000).toISOString(),\n        ...(agentConsoleReactions ? { reactions: safeName(agentConsoleReactions) ?? '' } : {}),\n"],
  ["      await bot.start({\n", "      await bot.start({\n        ...(agentConsoleChat ? { allowed_updates: ['message', 'edited_message', 'callback_query', 'message_reaction'] } : {}),\n"],
  ["    {\n      name: 'react',\n", `    {
      name: 'chat_history',
      description: ${JSON.stringify(CHAT_HISTORY_DESCRIPTION)},
      inputSchema: { type: 'object', properties: { chat_id: { type: 'string' }, ...${JSON.stringify(CHAT_HISTORY_PROPERTIES)} }, required: ['chat_id'] },
    },
    {
      name: 'react',
`],
  ["      case 'react': {\n", `      case 'chat_history': {
        const chat_id = String(args.chat_id ?? '')
        assertAllowedChat(chat_id)
        if (!agentConsoleChat) throw new Error('chat history is not available: restart the agent from the panel')
        if (!args.message_id) return { content: [{ type: 'text', text: agentConsoleChat.page(chat_id, args) }] }
        const opened = await agentConsoleChat.open(chat_id, args.message_id, {
          inbox: INBOX_DIR,
          download: async (id: string) => {
            const file = await bot.api.getFile(id)
            if (!file.file_path) throw new Error('Telegram returned no file_path — file may have expired')
            const res = await fetch(\`https://api.telegram.org/file/bot\${TOKEN}/\${file.file_path}\`)
            if (!res.ok) throw new Error(\`download failed: HTTP \${res.status}\`)
            return { bytes: Buffer.from(await res.arrayBuffer()), filePath: file.file_path }
          },
        })
        return { content: [{ type: 'text', text: opened.text }] }
      }
      case 'react': {
`],
  ["Telegram's Bot API exposes no history or search — you only see messages as they arrive. If you need earlier context, ask the user to paste it or summarize.", "The panel keeps the recent chat as the person sees it, your own messages included: chat_history searches it (query), shows a table of contents (overview), a place by date, or one message (message_id) with its file from Telegram. Use it only when needed, never read it all. The reactions attribute of <channel> lists reactions the person has put since their previous message."],
];

export function applyChatLogPatch(source) {
  if (source.includes(CHATLOG_MARK)) return { text: source, state: "already" };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  let out = source;
  for (const [from, to] of CHATLOG_EDITS) {
    const parts = out.split(from.replaceAll("\n", eol));
    if (parts.length !== 2) return { text: source, state: "no-anchor" };
    out = parts.join(to.replaceAll("\n", eol));
  }
  return { text: out, state: "patched" };
}

// --- Описания инструментов всегда перед агентом ----------------------------------
// Claude Code показывает инструменты MCP только именами, а описание отдаёт по запросу
// (ToolSearch). Запросив его однажды, агент в длинном разговоре живёт со старым: новых
// возможностей reply он не видел и отвечал, что их нет (13.12.2026, кружки). Пометка
// anthropic/alwaysLoad (Claude Code 2.1.285+) кладёт нынешнее описание в каждый запрос.
// Идёт последней: chat_history добавляет правка выше. У роутера чатов — то же (chat-mcp.mjs).
export const ALWAYS_LOAD_MARK = "agent-console: always load v1";
export const ALWAYS_LOAD_TOOLS = Object.freeze(["reply", "chat_history", "react", "download_attachment", "edit_message"]);
export function applyAlwaysLoadPatch(source) {
  if (source.includes(ALWAYS_LOAD_MARK)) return { text: source, state: "already" };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  let first = true;
  const text = source.replace(new RegExp(`(\\{\\r?\\n {6}name: '(?:${ALWAYS_LOAD_TOOLS.join("|")})',)(\\r?\\n)`, "g"), (_, head, end) => {
    const mark = first ? ` // ${ALWAYS_LOAD_MARK} (agent-console/console-core/plugin-reply-patch.mjs)` : "";
    first = false;
    return `${head}${eol}      _meta: { 'anthropic/alwaysLoad': true },${mark}${end}`;
  });
  return first ? { text: source, state: "no-anchor" } : { text, state: "patched" };
}

// --- Правка подписи и снятие реакции ---------------------------------------------
// Как у роутера и моста Codex (editOwnMessage, reactionOf в console-core/telegram-chat-actions.mjs;
// плагин наш модуль импортировать не может, поэтому тот же порядок — своим текстом, а
// tests/test-plugin-edit.mjs гоняет его в bun рядом с editOwnMessage на одних случаях):
// - edit_message правит и подпись своего фото или файла: editMessageText на ней отвечает
//   «there is no text in the message to edit» — тогда editMessageCaption (v1, 16.12.2026);
// - правка с разметкой MarkdownV2, которая не разобралась («can't parse entities»), уходит тем
//   же текстом обычным, как и подпись (v2);
// - react с пустым emoji снимает реакцию, а не шлёт пустую (v1).
// Якоря — из исходного плагина; вставка v1 обновляется до v2.
export const EDIT_MARK = "agent-console: edit v2";
const EDIT_V1_MARK = "agent-console: edit v1";
const EDIT_V1_TRY = `        let edited: any
        try {
          edited = await bot.api.editMessageText(
            args.chat_id as string,
            Number(args.message_id),
            args.text as string,
            ...(editParseMode ? [{ parse_mode: editParseMode }] : []),
          )
        } catch (err) {
          // Подпись к фото или файлу: текста у такого сообщения нет.
          if (!/no text in the message/i.test(String((err as Error)?.message ?? err))) throw err
          edited = await bot.api.editMessageCaption(args.chat_id as string, Number(args.message_id), { caption: args.text as string, ...(editParseMode ? { parse_mode: editParseMode } : {}) })
        }`;
const EDIT_V1_EDITS = [
  [`        await bot.api.setMessageReaction(args.chat_id as string, Number(args.message_id), [
          { type: 'emoji', emoji: args.emoji as ReactionTypeEmoji['emoji'] },
        ])`, `        // ${EDIT_V1_MARK} (agent-console/console-core/plugin-reply-patch.mjs)
        await bot.api.setMessageReaction(args.chat_id as string, Number(args.message_id), args.emoji ? [
          { type: 'emoji', emoji: args.emoji as ReactionTypeEmoji['emoji'] },
        ] : [])`],
  [`        const edited = await bot.api.editMessageText(
          args.chat_id as string,
          Number(args.message_id),
          args.text as string,
          ...(editParseMode ? [{ parse_mode: editParseMode }] : []),
        )`, EDIT_V1_TRY],
];
const EDIT_V1_TO_V2 = [
  [`// ${EDIT_V1_MARK} (`, `// ${EDIT_MARK} (`],
  [EDIT_V1_TRY, `        let edited: any
        {
          // Как editOwnMessage (console-core/telegram-chat-actions.mjs).
          const why = (err: unknown) => String((err as Error)?.message ?? err)
          const editAs = async (mode: 'MarkdownV2' | undefined) => {
            try {
              return await bot.api.editMessageText(args.chat_id as string, Number(args.message_id), args.text as string, ...(mode ? [{ parse_mode: mode }] : []))
            } catch (err) {
              // Подпись к фото или файлу: текста у такого сообщения нет.
              if (!/no text in the message/i.test(why(err))) throw err
              return await bot.api.editMessageCaption(args.chat_id as string, Number(args.message_id), { caption: args.text as string, ...(mode ? { parse_mode: mode } : {}) })
            }
          }
          try {
            edited = await editAs(editParseMode)
          } catch (err) {
            // Разметка не разобралась — тот же текст обычным.
            if (!editParseMode || !/can't parse entities/i.test(why(err))) throw err
            edited = await editAs(undefined)
          }
        }`],
];

export function applyEditPatch(source) {
  if (source.includes(EDIT_MARK)) return { text: source, state: "already" };
  const update = source.includes(EDIT_V1_MARK);
  const text = applyEdits(source, update ? EDIT_V1_TO_V2 : [...EDIT_V1_EDITS, ...EDIT_V1_TO_V2]);
  if (text === null) return { text: source, state: "no-anchor" };
  return { text, state: update ? "updated" : "patched" };
}

// --- Опрос ----------------------------------------------------------------------
// Агент не мог выложить опрос в канал (16.12.2026): у плагина нет sendPoll. Инструменты
// send_poll и stop_poll — те же, что у роутера чатов и моста Codex; проверка аргументов и
// итоги — console-core/telegram-poll.mjs, его путь — рядом с модулем ленты чата, который
// передаёт лаунчер. Чат — через assertAllowedChat, как у reply.
export const POLL_MARK = "agent-console: poll v1";
const POLL_TOOL_DEFS = () => `    {
      name: 'send_poll',
      _meta: { 'anthropic/alwaysLoad': true },
      description: ${JSON.stringify(POLL_DESCRIPTION)},
      inputSchema: { type: 'object', properties: { chat_id: { type: 'string' }, ...${JSON.stringify(POLL_PROPERTIES)} }, required: ['chat_id', 'question', 'options'] },
    },
    {
      name: 'stop_poll',
      _meta: { 'anthropic/alwaysLoad': true },
      description: ${JSON.stringify(STOP_POLL_DESCRIPTION)},
      inputSchema: { type: 'object', properties: { chat_id: { type: 'string' }, message_id: { type: 'string', description: 'id of the poll message from send_poll' } }, required: ['chat_id', 'message_id'] },
    },
    {
      name: 'react',
`;
const POLL_CASES = `      // ${POLL_MARK} (agent-console/console-core/plugin-reply-patch.mjs)
      case 'send_poll':
      case 'stop_poll': {
        const chat_id = String(args.chat_id ?? '')
        assertAllowedChat(chat_id)
        const pollModule = process.env.AGENT_CONSOLE_CHAT_LOG_MODULE
        if (!pollModule) throw new Error('polls are not available: restart the agent from the panel')
        const { pathToFileURL } = await import('node:url')
        const { dirname, join } = await import('node:path')
        const poll = await import(pathToFileURL(join(dirname(pollModule), 'telegram-poll.mjs')).href)
        if (req.params.name === 'stop_poll') {
          const stopped = await bot.api.raw.stopPoll({ chat_id, message_id: Number(args.message_id) })
          return { content: [{ type: 'text', text: poll.pollResultText(stopped) }] }
        }
        const sent = await bot.api.raw.sendPoll({ chat_id, ...poll.pollPayload(args) })
        return { content: [{ type: 'text', text: poll.pollSentText(sent.message_id) }] }
      }
      case 'react': {
`;

/** Опрос. Идёт после правок ленты чата и alwaysLoad: якоря — описание и ветка react. */
export function applyPollPatch(source) {
  if (source.includes(POLL_MARK)) return { text: source, state: "already" };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const edits = [
    [/ {4}\{\r?\n {6}name: 'react',\r?\n/g, POLL_TOOL_DEFS()],
    [/ {6}case 'react': \{\r?\n/g, POLL_CASES],
  ];
  let out = source;
  for (const [from, to] of edits) {
    if ((out.match(from) ?? []).length !== 1) return { text: source, state: "no-anchor" };
    out = out.replace(from, () => to.replaceAll("\n", eol));
  }
  return { text: out, state: "patched" };
}
