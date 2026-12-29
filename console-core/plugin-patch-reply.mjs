// Вставка reply context в server.ts Telegram-плагина Claude (корень правок —
// console-core/plugin-reply-patch.mjs;
// карта модулей — docs/ЧАТЫ.md, «Код правки плагина»).
//
// Ответ на сообщение в общем режиме: официальный Telegram-плагин Claude не говорит
// агенту, на какое сообщение человек ответил. «Этот давай» в ответ на присланный ботом
// файл приходил без подсказки, о чём речь (живой случай 06.11.2026).
//
// Плагин не наш, и в общем режиме сообщения читает он, поэтому панель дописывает в его
// server.ts одну вставку: в meta уведомления добавляются reply_to_message_id,
// reply_to_author и reply_quote (как у роутера чатов, режим «сессия на чат»). Лаунчер
// зовёт patchPluginServer перед каждым запуском агента:
// - вставка идемпотентна (метка PATCH_MARK), обновление плагина в новый каталог версии
//   получит её при следующем запуске;
// - якорь не найден (плагин переписали) — файл не трогается, лаунчер пишет
//   предупреждение и агент работает как раньше, просто без контекста ответа;
// - строки из сообщения проходят через safeName самого плагина: имя файла и текст
//   задаёт отправитель, а meta попадает в тег <channel>.

export const PATCH_MARK = "agent-console: reply context";
// Версия вставки. Поменялась — старая вставка вырезается и ставится новая: без этого
// улучшение не доехало бы до уже дополненного плагина.
export const PATCH_VERSION = 4;
const BEGIN = `// ${PATCH_MARK} v${PATCH_VERSION} begin`;
const END = `// ${PATCH_MARK} end`;

const ANCHOR = "        ...(imagePath ? { image_path: imagePath } : {}),\n";

const INSERT = `        ${BEGIN} (agent-console/console-core/plugin-reply-patch.mjs)
        ...(() => {
          // Пересланное: кто автор. Иначе пересланная реплика бота читается как слова человека.
          const o = ctx.message?.forward_origin
          if (!o) return {}
          const who = o.type === 'user' ? ((o.sender_user?.is_bot ? 'бот ' : '') + [o.sender_user?.first_name, o.sender_user?.last_name, o.sender_user?.username && '@' + o.sender_user.username].filter(Boolean).join(' '))
            : o.type === 'hidden_user' ? (o.sender_user_name ?? 'скрытый пользователь')
            : o.type === 'chat' ? 'чат ' + (o.sender_chat?.title ?? '')
            : o.type === 'channel' ? 'канал ' + (o.chat?.title ?? '') : 'неизвестный'
          return { forwarded_from: safeName(who.trim() || 'неизвестный') ?? '' }
        })(),
        ...(() => {
          const r = ctx.message?.reply_to_message
          if (!r) return {}
          const clip = (t?: string) => { const v = (t ?? '').replace(/\\s+/g, ' ').trim(); return v.length > 160 ? v.slice(0, 160) + '…' : v }
          const kind = r.audio ? 'аудио ' + (r.audio.file_name ?? r.audio.title ?? '')
            : r.voice ? 'голосовое' : r.video_note ? 'видеокружок'
            : r.video ? 'видео ' + (r.video.file_name ?? '') : r.animation ? 'GIF'
            : r.document ? 'файл ' + (r.document.file_name ?? '') : r.photo ? 'фото — посмотреть: chat_history с message_id ' + r.message_id
            : r.sticker ? 'стикер ' + (r.sticker.emoji ?? '') : ''
          const quote = [kind.trim() && '(' + kind.trim() + ')', clip(r.text ?? r.caption)].filter(Boolean).join(' ')
          return {
            reply_to_message_id: String(r.message_id),
            reply_to_author: safeName(r.from?.is_bot ? (r.from.username ?? 'bot') : (r.from?.username ?? String(r.from?.id ?? ''))) ?? '',
            ...(quote ? { reply_quote: safeName(quote) } : {}),
          }
        })(),
        ...(() => {
          // Управление компьютером в общем режиме: сообщение владельца снова открывает компьютер
          // после Ctrl+Esc (claude-router/computer-mcp.mjs). Файл и id ставит лаунчер.
          const seqFile = process.env.AGENT_CONSOLE_COMPUTER_SEQ, owner = process.env.AGENT_CONSOLE_COMPUTER_OWNER
          if (seqFile && owner && String(ctx.from?.id ?? '') === owner) {
            try { let n = 0; try { n = Number(readFileSync(seqFile, 'utf8')) || 0 } catch {} writeFileSync(seqFile, String(n + 1)) } catch {}
          }
          return {}
        })(),
        ${END}
`;

/** Убрать прежнюю вставку любой версии; v1 не имела строки конца и кончалась первой `})(),`. */
function stripOldPatch(source) {
  const start = source.indexOf(`// ${PATCH_MARK}`);
  if (start < 0) return source;
  const lineStart = source.lastIndexOf("\n", start) + 1;
  const endMark = source.indexOf(END, start);
  let cut;
  if (endMark >= 0) cut = source.indexOf("\n", endMark) + 1;
  else {
    const close = source.indexOf("})(),", start);
    if (close < 0) return source;
    cut = source.indexOf("\n", close) + 1;
  }
  return source.slice(0, lineStart) + source.slice(cut);
}

/** Вставка в текст server.ts. Возвращает {text, state}: patched | updated | already | no-anchor. */
export function applyReplyPatch(source) {
  if (source.includes(BEGIN)) return { text: source, state: "already" };
  const hadOld = source.includes(`// ${PATCH_MARK}`);
  if (hadOld) source = stripOldPatch(source);
  // Файл может быть с CRLF: якорь ищется по строке без конца строки, вставка — тем же концом.
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const anchor = ANCHOR.replace(/\n$/, eol);
  const at = source.indexOf(anchor);
  if (at < 0 || source.indexOf(anchor, at + 1) >= 0 || !source.includes("function safeName(")) return { text: source, state: "no-anchor" };
  const insert = INSERT.replaceAll("\n", eol);
  return { text: source.slice(0, at + anchor.length) + insert + source.slice(at + anchor.length), state: hadOld ? "updated" : "patched" };
}
