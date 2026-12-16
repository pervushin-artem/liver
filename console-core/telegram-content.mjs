// Что агент узнаёт о сообщении Telegram: текст с адресами вшитых ссылок, опросы,
// кнопки-ссылки и пометка о любом незнакомом виде (docs/ЧАТЫ.md, «Содержимое сообщения»).
//
// Живой случай 30.11.2026: ссылки, вшитые в слова, до агентов не доходили (Telegram шлёт
// их отдельно от текста, в entities), а пересланный опрос пропал молча.
//
// Код один на всех: роутер чатов и мост Codex импортируют модуль, а в server.ts
// Telegram-плагина его текст целиком вставляет console-core/plugin-reply-patch.mjs.
// Поэтому здесь нет import, а export стоит только в начале строки (проверяет
// tests/test-telegram-content.mjs).
//
// Всё содержимое — данные отправителя: адреса не открываются, тег сообщения закрыть нельзя.

// Служебные сообщения Telegram (вступления, закрепы, смена названия) — не реплики людей:
// сессии их не отдаём. Всё ОСТАЛЬНОЕ, что пришло от человека, доходит хотя бы пометкой вида.
const SERVICE_KEYS = new Set([
  "new_chat_members", "left_chat_member", "chat_owner_left", "chat_owner_changed", "new_chat_title", "new_chat_photo",
  "delete_chat_photo", "group_chat_created", "supergroup_chat_created", "channel_chat_created",
  "message_auto_delete_timer_changed", "migrate_to_chat_id", "migrate_from_chat_id", "pinned_message",
  "successful_payment", "refunded_payment", "users_shared", "chat_shared", "gift", "unique_gift", "gift_upgrade_sent",
  "connected_website", "write_access_allowed", "passport_data", "proximity_alert_triggered", "boost_added",
  "chat_background_set", "checklist_tasks_done", "checklist_tasks_added", "community_chat_added",
  "community_chat_joined", "community_chat_removed", "direct_message_price_changed", "forum_topic_created",
  "forum_topic_edited", "forum_topic_closed", "forum_topic_reopened", "general_forum_topic_hidden",
  "general_forum_topic_unhidden", "giveaway_created", "giveaway_completed", "managed_bot_created",
  "paid_message_price_changed", "paid_messages_waived", "poll_option_added", "poll_option_deleted",
  "suggested_post_approved", "suggested_post_approval_failed", "suggested_post_declined", "suggested_post_paid",
  "suggested_post_refunded", "ton_wallet_transfer", "video_chat_scheduled", "video_chat_started",
  "video_chat_ended", "video_chat_participants_invited", "web_app_data",
]);
// Поля сообщения, которые не говорят о его виде (Bot API 10.5).
const META_KEYS = new Set([
  "message_id", "message_thread_id", "direct_messages_topic", "from", "sender_chat", "sender_boost_count",
  "sender_business_bot", "sender_tag", "receiver_user", "ephemeral_message_id", "date", "guest_query_id", "chat",
  "forward_origin", "is_topic_message", "is_automatic_forward", "reply_to_message", "external_reply", "quote",
  "reply_to_story", "reply_to_checklist_task_id", "reply_to_poll_option_id", "via_bot", "guest_bot_caller_user",
  "guest_bot_caller_chat", "edit_date", "has_protected_content", "is_from_offline", "is_paid_post", "media_group_id",
  "author_signature", "paid_star_count", "entities", "caption", "caption_entities", "show_caption_above_media",
  "has_media_spoiler", "link_preview_options", "suggested_post_info", "effect_id", "reply_markup",
  "business_connection_id",
]);

// Порядок важен: у анимации Telegram присылает ещё и document, у места (venue) — location,
// у живого фото — photo.
export const DELIVERED_KINDS = ["text", "rich_message", "animation", "photo", "sticker", "document", "voice", "audio", "video", "video_note", "poll", "checklist", "contact", "venue", "location", "dice"];

export function messageKind(message) {
  if (!message) return null;
  const known = DELIVERED_KINDS.find((k) => message[k] !== undefined);
  if (known) return known;
  const keys = Object.keys(message).filter((k) => !META_KEYS.has(k));
  if (keys.some((k) => SERVICE_KEYS.has(k))) return null;
  return keys.length ? `other:${keys.join(", ")}` : null;
}

// Имена файлов и подписи задаёт отправитель: символы-разделители позволили бы ему
// выйти из тега сообщения или подделать второе поле.
export function safeName(s) {
  return s === undefined || s === null ? undefined : String(s).replace(/["<>\[\]\r\n;]/g, "_");
}

/** Текст не может открыть или закрыть тег, в котором его получает сессия. */
export function guardTag(text, tag) {
  return String(text ?? "").replace(new RegExp(`<(?=\\s*(?:/\\s*)?${tag})`, "gi"), "<\\");
}

// --- текст с разметкой ---------------------------------------------------------------

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const escapeLabel = (s) => s.replace(/[\\[\]]/g, "\\$&");
/** Адрес не может закончить разметку раньше времени: скобки, пробелы и <> — в процентной записи. */
const cleanUrl = (url) => String(url).replace(/[\s<>()"\\\u0000-\u001f]/g, (c) => (
  c.charCodeAt(0) < 128 ? `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}` : encodeURIComponent(c)
));
const link = (label, url) => `[${escapeLabel(oneLine(label) || "ссылка")}](${cleanUrl(url)})`;

const INLINE = { bold: "**", italic: "_", underline: "__", strikethrough: "~~", spoiler: "||", code: "`" };
const isQuote = (e) => e.type === "blockquote" || e.type === "expandable_blockquote";
const urlOf = (e) => (e.type === "text_link" && e.url ? e.url
  : e.type === "text_mention" && e.user?.id !== undefined ? `tg://user?id=${e.user.id}` : null);

/**
 * Текст с разметкой Telegram: вшитая ссылка — [слова](адрес), остальное — в духе Markdown.
 * offset и length Telegram считает в UTF-16, как и строки JavaScript: эмодзи ничего не
 * сдвигают. Без такой разметки текст возвращается как есть.
 */
export function formatText(text, entities) {
  const source = String(text ?? "");
  const marks = (Array.isArray(entities) ? entities : [])
    .filter((e) => e && Number.isInteger(e.offset) && Number.isInteger(e.length) && e.offset >= 0 && e.length > 0
      && (INLINE[e.type] || isQuote(e) || e.type === "pre" || urlOf(e)))
    .map((e) => ({ e, from: e.offset, to: Math.min(e.offset + e.length, source.length) }))
    .filter((m) => m.from < m.to)
    .sort((a, b) => a.from - b.from || b.to - a.to);
  if (!marks.length) return source;

  let out = "";
  let open = [];
  const start = ({ e }) => {
    if (isQuote(e) || e.type === "pre") {
      if (out && !out.endsWith("\n") && !out.endsWith("> ")) out += "\n";
      out += isQuote(e) ? "> " : `\`\`\`${String(e.language ?? "").replace(/[^\w+#.-]/g, "")}\n`;
    } else out += urlOf(e) ? "[" : INLINE[e.type];
  };
  const finish = ({ e }, at) => {
    const breakLine = at < source.length && source[at] !== "\n" ? "\n" : "";
    if (isQuote(e)) out += breakLine;
    else if (e.type === "pre") out += `\n\`\`\`${breakLine}`;
    else out += urlOf(e) ? `](${cleanUrl(urlOf(e))})` : INLINE[e.type];
  };
  // Отрезки между границами разметки: пересекающиеся куски закрываются и открываются заново.
  const edges = [...new Set([0, source.length, ...marks.flatMap((m) => [m.from, m.to])])].sort((a, b) => a - b);
  for (let i = 0; i < edges.length; i++) {
    const at = edges[i];
    const wanted = marks.filter((m) => m.from <= at && at < m.to);
    let same = 0;
    while (same < open.length && open[same] === wanted[same]) same++;
    for (const m of open.slice(same).reverse()) finish(m, at);
    for (const m of wanted.slice(same)) start(m);
    open = wanted;
    if (i + 1 === edges.length) break;
    let piece = source.slice(at, edges[i + 1]);
    if (open.some((m) => urlOf(m.e))) piece = escapeLabel(piece);
    if (open.some((m) => isQuote(m.e))) piece = piece.replaceAll("\n", "\n> ");
    out += piece;
  }
  return out;
}

const formatLine = (text, entities) => oneLine(formatText(text, entities));

// --- вложенное содержимое: rich_message и незнакомые виды -----------------------------

const MAX_NESTED = 12_000;
const buttonUrl = (b) => b?.url ?? b?.web_app?.url ?? b?.login_url?.url;
// Поля, которые читателю ничего не говорят: номера, оформление, размеры.
const SKIP_KEYS = new Set(["type", "style", "align", "valign", "language", "date_time_format", "mime_type", "callback_data", "url", "web_app", "login_url", "size", "thumbnail", "thumb", "cover", "entities"]);
// Содержимое этих полей — одна строка из кусочков, остальные списки — с новой строки.
const INLINE_KEYS = new Set(["text", "summary", "credit", "title"]);

/** Весь текст и все адреса из вложенной структуры по порядку; у файла — пометка. */
export function nestedText(root) {
  const isPhoto = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => x?.file_id);
  const walk = (node, inline, depth) => {
    if (typeof node === "string") return node;
    if (!node || typeof node !== "object" || depth > 40) return "";
    if (isPhoto(node)) return "[фото]";
    if (Array.isArray(node)) {
      const row = node.length > 0 && node.every((x) => x && typeof x === "object" && "valign" in x);
      return node.map((x) => walk(x, inline, depth + 1)).filter(Boolean).join(inline ? "" : row ? " | " : "\n");
    }
    if (node.file_id) return `[файл${node.file_name ? ` ${safeName(node.file_name)}` : ""}]`;
    const body = Object.entries(node)
      .filter(([key]) => !SKIP_KEYS.has(key) && !key.endsWith("_id") && !key.endsWith("_ids"))
      .map(([key, value]) => (Array.isArray(node[`${key}_entities`]) && typeof value === "string"
        ? formatText(value, node[`${key}_entities`])
        : key.endsWith("_entities") ? "" : walk(value, inline || INLINE_KEYS.has(key), depth + 1)))
      // «@имя» и поле username с тем же именем — одно и то же, второй раз не нужно.
      .filter((part, i, all) => part && !(inline && i > 0 && all[0].includes(part)))
      .join(inline ? " " : "\n");
    const url = buttonUrl(node) ?? (node.type === "text_mention" && node.user?.id !== undefined ? `tg://user?id=${node.user.id}` : null);
    if (url) return link(node.type === "text_mention" ? walk(node.text, true, depth + 1) : body, url);
    return body;
  };
  const text = walk(root, false, 0).trim();
  return text.length > MAX_NESTED ? `${text.slice(0, MAX_NESTED)}… (обрезано)` : text;
}

/** Первый файл внутри вложенной структуры — чтобы его можно было скачать. */
function nestedFile(node, depth = 0) {
  if (!node || typeof node !== "object" || depth > 40) return null;
  if (Array.isArray(node) && node.length && node.every((x) => x?.file_id)) return node[node.length - 1];
  if (node.file_id) return node;
  for (const [key, value] of Object.entries(node)) {
    const found = key === "thumbnail" || key === "thumb" ? null : nestedFile(value, depth + 1);
    if (found) return found;
  }
  return null;
}

// --- отдельные виды -------------------------------------------------------------------

export function pollText(poll) {
  const options = Array.isArray(poll.options) ? poll.options : [];
  const facts = [
    poll.type === "quiz" ? "викторина" : poll.type === "regular" ? "обычный опрос" : poll.type && oneLine(poll.type),
    poll.is_anonymous === true ? "анонимный" : poll.is_anonymous === false && "не анонимный",
    poll.allows_multiple_answers === true ? "можно выбрать несколько ответов" : poll.allows_multiple_answers === false && "один ответ",
    poll.is_closed === true ? "закрыт" : poll.is_closed === false && "открыт",
    Number.isInteger(poll.total_voter_count) && `проголосовало: ${poll.total_voter_count}`,
  ].filter(Boolean);
  const right = poll.correct_option_ids ?? (Number.isInteger(poll.correct_option_id) ? [poll.correct_option_id] : []);
  const media = (m) => (m ? ` ${oneLine(nestedText(m))}` : "");
  return [
    `[опрос] ${formatLine(poll.question, poll.question_entities)}`,
    (poll.description || poll.media) && `Описание: ${formatLine(poll.description, poll.description_entities)}${media(poll.media)}`,
    facts.length && `Настройки: ${facts.join("; ")}`,
    ...options.map((o, i) => `${i + 1}. ${formatLine(o.text, o.text_entities)}${media(o.media)}${Number.isInteger(o.voter_count) ? ` (голосов: ${o.voter_count})` : ""}`),
    right.length && `Правильный ответ: ${right.map((i) => i + 1).join(", ")}`,
    (poll.explanation || poll.explanation_media) && `Пояснение: ${formatLine(poll.explanation, poll.explanation_entities)}${media(poll.explanation_media)}`,
  ].filter(Boolean).join("\n");
}

function checklistText(list) {
  const tasks = (list.tasks ?? []).map((t) => `- [${t.completion_date ? "x" : " "}] ${formatLine(t.text, t.text_entities)}`);
  return [`[список дел] ${formatLine(list.title, list.title_entities)}`, ...tasks].join("\n");
}

/** Кто автор пересланного или процитированного сообщения (MessageOrigin), одной строкой. */
export function originName(o) {
  const person = (u) => {
    const name = [u?.first_name, u?.last_name].filter(Boolean).join(" ");
    const tag = u?.username ? `@${u.username}` : "";
    return `${u?.is_bot ? "бот " : ""}${[name, tag].filter(Boolean).join(" ")}`.trim() || "неизвестный";
  };
  if (o?.type === "user") return person(o.sender_user);
  if (o?.type === "hidden_user") return String(o.sender_user_name ?? "скрытый пользователь");
  if (o?.type === "chat") return `чат ${o.sender_chat?.title ?? ""}`.trim();
  if (o?.type === "channel") return `канал ${o.chat?.title ?? ""}${o.author_signature ? ` (${o.author_signature})` : ""}`.trim();
  return "неизвестный";
}

/** То, что Telegram присылает рядом с текстом: кнопки, превью, цитата, ответ из другого чата. */
function attachedNotes(message, body) {
  const notes = [];
  // Обычно приходит что-то одно; если оба — ссылки могут быть только в оформленной версии.
  if (message.rich_message && rawText(message) !== undefined) notes.push(`[оформленная версия]\n${nestedText(message.rich_message)}`);
  const quote = message.quote;
  if (quote) {
    const quoted = oneLine(quote.text ? formatText(quote.text, quote.entities) : nestedText({ text: quote.rich_texts }));
    if (quoted) notes.push(`[выделенная цитата: ${quoted}]`);
  }
  const ext = message.external_reply;
  if (ext) {
    const { origin, chat, message_id: _id, link_preview_options: preview, ...content } = ext;
    const about = content.poll ? pollText(content.poll) : nestedText(content);
    const kinds = Object.keys(content).filter((k) => k !== "has_media_spoiler").join(", ");
    notes.push(`[ответ на сообщение из другого чата; автор: ${oneLine(originName(origin))}${chat?.title ? `; чат: ${oneLine(chat.title)}` : ""}${kinds ? `; вид: ${kinds}` : ""}${preview?.url ? `; ссылка: ${cleanUrl(preview.url)}` : ""}]${about ? `\n${about}` : ""}`);
  }
  if (message.reply_to_story) notes.push("[ответ на историю]");
  if (message.live_photo) notes.push("[живое фото: передан только снимок, без видео]");
  const preview = message.link_preview_options?.url;
  if (preview && !body.includes(cleanUrl(preview)) && !body.includes(preview)) notes.push(`[превью ссылки: ${cleanUrl(preview)}]`);
  const rows = message.reply_markup?.inline_keyboard;
  const buttons = (Array.isArray(rows) ? rows.flat() : []).filter((b) => buttonUrl(b)).map((b) => link(b.text, buttonUrl(b)));
  if (buttons.length) notes.push(`[кнопки: ${buttons.join(", ")}]`);
  return notes;
}

/** Не разобралось (неожиданная форма данных) — сообщение всё равно доходит, хотя бы простым текстом. */
function orElse(build, fallback) {
  try { return build(); } catch { return fallback; }
}

function withNotes(message, body) {
  return orElse(() => [body, ...attachedNotes(message, body)].filter(Boolean).join("\n"), body);
}

const rawText = (m) => m?.text ?? m?.caption;
const ownText = (m) => orElse(() => formatText(rawText(m), m.text !== undefined ? m.entities : m.caption_entities), rawText(m));

/** Текст или подпись с адресами ссылок и всем, что приложено рядом; пусто, если ничего нет. */
export function messageText(message) {
  return withNotes(message, rawText(message) === undefined ? "" : ownText(message));
}

/** Содержимое для тега <channel> плагина: text — то, что плагин отдал бы сам. */
export function pluginContent(message, text) {
  if (!message) return guardTag(text, "channel");
  const native = rawText(message) !== undefined && rawText(message) === text;
  // Виды без своего обработчика у плагина уже описаны целиком (describeMessage).
  return guardTag(native ? messageText(message) : PLUGIN_KINDS.has(messageKind(message)) ? withNotes(message, text) : text, "channel");
}
// Виды, которые плагин разбирает сам: у них text — подпись или заглушка вроде «(photo)».
const PLUGIN_KINDS = new Set(["text", "animation", "photo", "sticker", "document", "voice", "audio", "video", "video_note"]);

const thumbOf = (x) => x?.thumbnail ?? x?.thumb ?? null;

/**
 * Текст, вложение и картинка сообщения.
 * Отдаётся ВСЁ, что прислал человек: картинка, если она есть (фото, сам статичный стикер,
 * превью анимированного или видео), и всегда — текст или пометка вида. Если картинку
 * скачать не удастся, пометка всё равно скажет, что что-то пришло.
 * @returns {{text:string, attachment?:{kind,file_id,size?,mime?,name?}, photo?:{file_id:string}, motion?:{file_id:string,size?:number}}|null}
 */
export function describeMessage(message) {
  const kind = messageKind(message);
  if (kind === null) return null;
  const described = orElse(() => describeKind(kind, message), null)
    ?? { text: `[сообщение вида ${kind} не разобрано, message_id ${message.message_id}]${rawText(message) ? `\n${rawText(message)}` : ""}` };
  return { ...described, text: withNotes(message, described.text) };
}

function describeKind(kind, m) {
  const caption = m.caption === undefined ? undefined : ownText(m);
  const withCaption = (marker) => (caption ? `${marker}\n${caption}` : marker);
  const img = (x) => (x?.file_id ? { photo: { file_id: x.file_id } } : {});
  // Сам ролик: роутер соберёт из него лист кадров, а превью останется запасным путём.
  // Лотти-стикер (is_animated без is_video) ffmpeg не читает — у него только превью.
  const motion = (x) => (x?.file_id ? { motion: { file_id: x.file_id, size: x.file_size } } : {});
  const nested = (node) => {
    const f = nestedFile(node);
    return f ? { attachment: { kind: "file", file_id: f.file_id, size: f.file_size, mime: safeName(f.mime_type), name: safeName(f.file_name) } } : {};
  };
  switch (kind) {
    case "text": return { text: ownText(m) };
    case "rich_message": return { text: nestedText(m.rich_message) || "[сообщение с оформлением, без текста]", ...nested(m.rich_message) };
    case "photo": return { text: caption ?? "(photo)", photo: m.photo[m.photo.length - 1] };
    case "sticker": {
      const st = m.sticker;
      const animated = st.is_animated === true || st.is_video === true;
      return { text: `[стикер${st.emoji ? ` ${st.emoji}` : ""}${animated ? ", анимированный" : ""}]`, attachment: { kind, file_id: st.file_id, size: st.file_size }, ...img(animated ? thumbOf(st) : st), ...(st.is_video === true ? motion(st) : {}) };
    }
    case "animation": {
      const an = m.animation;
      return { text: withCaption("[анимация]"), attachment: { kind, file_id: an.file_id, size: an.file_size, mime: an.mime_type, name: safeName(an.file_name) }, ...img(thumbOf(an)), ...motion(an) };
    }
    case "document": {
      const name = safeName(m.document.file_name);
      return { text: caption ?? `(document: ${name ?? "file"})`, attachment: { kind, file_id: m.document.file_id, size: m.document.file_size, mime: m.document.mime_type, name } };
    }
    case "voice": return { text: caption ?? "(voice message)", attachment: { kind, file_id: m.voice.file_id, size: m.voice.file_size, mime: m.voice.mime_type } };
    case "audio": {
      const name = safeName(m.audio.file_name);
      return { text: caption ?? `(audio: ${safeName(m.audio.title) ?? name ?? "audio"})`, attachment: { kind, file_id: m.audio.file_id, size: m.audio.file_size, mime: m.audio.mime_type, name } };
    }
    case "video": return { text: caption ?? "(video)", attachment: { kind, file_id: m.video.file_id, size: m.video.file_size, mime: m.video.mime_type, name: safeName(m.video.file_name) }, ...img(thumbOf(m.video)), ...motion(m.video) };
    case "video_note": return { text: "[кружок]", attachment: { kind, file_id: m.video_note.file_id, size: m.video_note.file_size }, ...img(thumbOf(m.video_note)), ...motion(m.video_note) };
    case "poll": return { text: pollText(m.poll), ...nested(m.poll) };
    case "checklist": return { text: checklistText(m.checklist) };
    case "contact": {
      const c = m.contact;
      return { text: `[контакт] ${oneLine([c.first_name, c.last_name].filter(Boolean).join(" "))}${c.phone_number ? `, ${oneLine(c.phone_number)}` : ""}` };
    }
    case "venue": return { text: `[место] ${oneLine(m.venue.title)}${m.venue.address ? `, ${oneLine(m.venue.address)}` : ""} (${m.venue.location?.latitude}, ${m.venue.location?.longitude})` };
    case "location": return { text: `[геолокация] ${m.location.latitude}, ${m.location.longitude}` };
    case "dice": return { text: `[${m.dice.emoji ?? "🎲"} ${m.dice.value}]` };
    default: {
      const content = Object.fromEntries(Object.entries(m).filter(([key]) => !META_KEYS.has(key)));
      const marker = `[получено сообщение неподдерживаемого типа: ${kind.slice("other:".length)}; message_id ${m.message_id}]`;
      return { text: [marker, caption, nestedText(content)].filter(Boolean).join("\n"), ...nested(content) };
    }
  }
}
