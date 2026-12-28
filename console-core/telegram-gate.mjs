// Кого пускать к агенту Claude в режиме «сессия на чат» — правило официального
// Telegram-плагина, перенесённое один в один (docs/ЧАТЫ.md).
//
// Почему копия, а не своё правило. В общем режиме сообщения пропускает сам плагин
// (server.ts, функция gate). Роутер чатов заменяет плагин как потребитель getUpdates, и
// оператор не должен заметить разницы в том, КТО может писать агенту: тот же
// access.json, те же dmPolicy, allowFrom, groups (requireMention/allowFrom),
// mentionPatterns, ответ на сообщение бота считается упоминанием, тот же статический
// снимок при 2FA. Равенство проверяется исполнением: tests/test-telegram-gate.mjs
// прогоняет одни и те же обновления через этот модуль и через функцию gate(),
// вырезанную из установленного server.ts.
//
// Сознательное отличие одно: текстовый ответ «yes abcde» на запрос разрешения здесь НЕ
// перехватывается. Подтверждения идут только кнопками и только от владельца
// (claude-router/permission-relay.mjs): в группе «yes abcde» мог бы написать кто угодно.

import { randomBytes } from "node:crypto";

import { originName } from "./telegram-content.mjs";

export const CHAT_KEY_RE = /^(dm|grp)-\d{1,20}$/;

/** Ключ каталога чата: личка — по id человека, группа — по модулю id чата. */
export function chatKeyOf(chat) {
  if (!chat || chat.id === undefined || chat.id === null) return null;
  const id = String(chat.id);
  if (!/^-?\d{1,20}$/.test(id)) return null;
  let key = null;
  if (chat.type === "private") key = id.startsWith("-") ? null : `dm-${id}`;
  else if (chat.type === "group" || chat.type === "supergroup") key = `grp-${id.replace(/^-/, "")}`;
  return key && CHAT_KEY_RE.test(key) ? key : null;
}

/** Обратно к chatKeyOf: номер чата Telegram. */
export function chatIdOfKey(key) {
  return key.startsWith("grp-") ? `-${key.slice(4)}` : key.slice(3);
}

export function isChatKey(key) {
  return typeof key === "string" && CHAT_KEY_RE.test(key);
}

export function defaultAccess() {
  return { dmPolicy: "pairing", allowFrom: [], groups: {}, pending: {} };
}

/** Разбор содержимого access.json — как readAccessFile() плагина (без его побочных эффектов). */
export function normalizeAccess(parsed) {
  const p = parsed && typeof parsed === "object" ? parsed : {};
  return {
    dmPolicy: p.dmPolicy ?? "pairing",
    allowFrom: p.allowFrom ?? [],
    groups: p.groups ?? {},
    pending: p.pending ?? {},
    mentionPatterns: p.mentionPatterns,
    ackReaction: p.ackReaction,
    replyToMode: p.replyToMode,
    textChunkLimit: p.textChunkLimit,
    chunkMode: p.chunkMode,
  };
}

/** Статический режим (2FA): снимок при старте, спаривание понижено до списка. */
export function staticSnapshot(access) {
  const a = { ...access, pending: {} };
  if (a.dmPolicy === "pairing") a.dmPolicy = "allowlist";
  return a;
}

export function pruneExpired(access, now = Date.now()) {
  let changed = false;
  for (const [code, p] of Object.entries(access.pending)) {
    if (p.expiresAt < now) {
      delete access.pending[code];
      changed = true;
    }
  }
  return changed;
}

export function isMentioned(message, botUsername, extraPatterns) {
  const entities = message?.entities ?? message?.caption_entities ?? [];
  const text = message?.text ?? message?.caption ?? "";
  for (const e of entities) {
    if (e.type === "mention") {
      const mentioned = text.slice(e.offset, e.offset + e.length);
      if (mentioned.toLowerCase() === `@${botUsername}`.toLowerCase()) return true;
    }
    if (e.type === "text_mention" && e.user?.is_bot && e.user.username === botUsername) return true;
  }
  // Ответ на сообщение бота — неявное упоминание.
  if (message?.reply_to_message?.from?.username === botUsername) return true;
  for (const pat of extraPatterns ?? []) {
    try {
      if (new RegExp(pat, "i").test(text)) return true;
    } catch {
      // Неверное регулярное выражение пользователя — пропустить.
    }
  }
  return false;
}

/**
 * Решение по входящему сообщению. `access` мутируется ровно так же, как у плагина
 * (просроченные коды, новый код спаривания), и `save` — признак, что файл надо
 * записать (вызывающий не пишет его в статическом режиме).
 *
 * @returns {{action:"deliver"}|{action:"drop"}|{action:"pair",code:string,isResend:boolean}} и поле save
 */
export function gateMessage(access, message, botUsername, { now = Date.now(), newCode = () => randomBytes(3).toString("hex") } = {}) {
  let save = pruneExpired(access, now);
  const done = (r) => ({ ...r, save });
  if (access.dmPolicy === "disabled") return done({ action: "drop" });
  const from = message?.from;
  if (!from) return done({ action: "drop" });
  const senderId = String(from.id);
  const chatType = message?.chat?.type;

  if (chatType === "private") {
    if (access.allowFrom.includes(senderId)) return done({ action: "deliver" });
    if (access.dmPolicy === "allowlist") return done({ action: "drop" });
    for (const [code, p] of Object.entries(access.pending)) {
      if (p.senderId === senderId) {
        if ((p.replies ?? 1) >= 2) return done({ action: "drop" });
        p.replies = (p.replies ?? 1) + 1;
        save = true;
        return done({ action: "pair", code, isResend: true });
      }
    }
    if (Object.keys(access.pending).length >= 3) return done({ action: "drop" });
    const code = newCode();
    access.pending[code] = { senderId, chatId: String(message.chat.id), createdAt: now, expiresAt: now + 60 * 60 * 1000, replies: 1 };
    save = true;
    return done({ action: "pair", code, isResend: false });
  }

  if (chatType === "group" || chatType === "supergroup") {
    const groupId = String(message.chat.id);
    const policy = access.groups[groupId];
    if (!policy) return done({ action: "drop" });
    const groupAllowFrom = policy.allowFrom ?? [];
    const requireMention = policy.requireMention ?? true;
    if (groupAllowFrom.length > 0 && !groupAllowFrom.includes(senderId)) return done({ action: "drop" });
    if (requireMention && !isMentioned(message, botUsername, access.mentionPatterns)) return done({ action: "drop" });
    return done({ action: "deliver" });
  }
  return done({ action: "drop" });
}

/** Команды бота (/start, /help, /status) — только в личке, без спаривания. */
export function dmCommandGate(access, message, now = Date.now()) {
  if (message?.chat?.type !== "private" || !message.from) return null;
  const save = pruneExpired(access, now);
  const senderId = String(message.from.id);
  if (access.dmPolicy === "disabled") return null;
  if (access.dmPolicy === "allowlist" && !access.allowFrom.includes(senderId)) return null;
  return { senderId, save };
}

/** Исходящие: писать можно только туда, откуда входящее было бы пропущено. */
export function chatAllowed(access, chatId) {
  const id = String(chatId);
  return access.allowFrom.includes(id) || id in access.groups;
}

/**
 * Деление длинного текста — chunk() плагина; одно у роутера чатов и моста Codex. mode
 * "newline" режет по абзацу, строке или пробелу во второй половине куска, иначе — по пределу.
 * Разрез по пределу не делит пару суррогатов: эмодзи не превращается в два «�».
 */
export function chunkText(text, limit, mode) {
  if (text.length <= limit) return [text];
  const out = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = limit;
    if (mode === "newline") {
      const para = rest.lastIndexOf("\n\n", limit);
      const line = rest.lastIndexOf("\n", limit);
      const space = rest.lastIndexOf(" ", limit);
      cut = para > limit / 2 ? para : line > limit / 2 ? line : space > 0 ? space : limit;
    }
    if (cut === limit && cut > 1 && isHighSurrogate(rest.charCodeAt(cut - 1))) cut--;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest) out.push(rest);
  return out;
}
const isHighSurrogate = (code) => code >= 0xd800 && code <= 0xdbff;

// --- кому адресовано сообщение группы ----------------------------------------------
//
// Наблюдённый сбой (живая проверка оператора): в группе два бота-агента, requireMention
// выключен; оператор ответил реплаем на сообщение Агента 1 — ответили ОБА. Причина в
// плагине: модели уходят только текст и chat_id/message_id/user/ts, без того, что это
// ответ на сообщение ДРУГОГО бота и кого упомянули. Правилом в промпте это не лечится —
// агент просто не знает адресата.
//
// Решение оператора: агент ВИДИТ каждое допущенное сообщение группы (полный контекст),
// но ОТВЕЧАТЬ может только на адресованное ему. Код решает две вещи:
// - адресата, который уходит в заголовок явно: me | other:<бот> | other:human | everyone;
// - можно ли на сообщение отвечать (answerable). Неотвечаемое идёт сессии только как
//   контекст: хода не начинает, а reply_to/react на него роутер отвергает.
// Мне: реплай на моё сообщение, упоминание меня (@имя или text_mention), мой mentionPatterns.
// Другому боту: реплай на его сообщение или упомянуты только боты. Человеку: реплай
// человеку или упомянуты только люди. Всем (everyone): ни реплая, ни упоминаний —
// отвечать можно по настройке unaddressed: all (по умолчанию), first-responder, none.
// Боты различаются по правилу Telegram: имя бота кончается на «bot»; у text_mention есть is_bot.

export const UNADDRESSED_POLICIES = ["all", "none", "first-responder"];
const isBotName = (name) => /bot$/i.test(String(name ?? ""));

export function messageMentions(message) {
  const entities = message?.entities ?? message?.caption_entities ?? [];
  const text = message?.text ?? message?.caption ?? "";
  const out = [];
  for (const e of entities) {
    if (e.type === "mention") {
      const name = text.slice(e.offset, e.offset + e.length).replace(/^@/, "");
      if (name) out.push({ name: name.toLowerCase(), bot: isBotName(name) });
    } else if (e.type === "text_mention" && e.user) {
      out.push({ name: String(e.user.username ?? e.user.id).toLowerCase(), bot: e.user.is_bot === true });
    }
  }
  return out;
}

/**
 * @returns {{answerable:boolean, needsClaim:boolean, reason:string, header:{addressed_to:string,
 *   reply_to_message_id?:string, reply_to_author?:string, reply_quote?:string, mentions:string[]}}}
 * needsClaim — отвечать можно, только если этот агент первым взял сообщение (first-responder).
 */
// Обращение по имени («Тимур, …»): из имени бота в Telegram берутся слова, похожие на
// имя, — служебные («бот», «тестовый», «агент») именем не считаются. Склонение
// («Тимуру», «Тимуром») ловится окончанием до трёх букв.
const NAME_STOPWORDS = new Set(["бот", "bot", "тестовый", "тест", "test", "агент", "agent", "ai", "ии", "помощник", "assistant", "мой", "наш", "the"]);

/** Имена, по которым к боту обращаются в тексте: полное имя и его «именные» слова. */
export function nameAliases(...names) {
  const out = new Set();
  for (const raw of names) {
    const full = String(raw ?? "").trim().toLowerCase();
    if (!full) continue;
    if ([...full].length >= 3) out.add(full);
    for (const word of full.split(/[^\p{L}\p{N}]+/u)) if ([...word].length >= 3 && !NAME_STOPWORDS.has(word) && !/^\p{N}+$/u.test(word)) out.add(word);
  }
  return [...out];
}

function nameIndex(text, aliases) {
  let best = -1;
  for (const alias of aliases) {
    const esc = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = new RegExp(`(?<![\\p{L}\\p{N}])${esc}\\p{L}{0,3}(?![\\p{L}\\p{N}])`, "iu").exec(text);
    if (m && (best < 0 || m.index < best)) best = m.index;
  }
  return best;
}

/**
 * Что было в сообщении, на которое ответили, одной строкой: текст или подпись, а у
 * файла без подписи — его вид и имя. Без этого ответ на присланный ботом звук или
 * документ («этот давай») приходил агенту без единой подсказки, о чём речь
 * (живой случай 06.11.2026).
 */
// photoHint — как агенту Claude открыть картинку, на которую ответили: Codex получает её
// картинкой сразу (bridge.mjs), Claude — по номеру через chat_history (16.12.2026).
export function replySummary(reply, limit = 160, { photoHint = "" } = {}) {
  if (!reply) return "";
  const clip = (t) => { const v = String(t ?? "").replace(/\s+/g, " ").trim(); return v.length > limit ? `${v.slice(0, limit)}…` : v; };
  const text = clip(reply.text ?? reply.caption);
  const file = (() => {
    if (reply.audio) return `аудио ${reply.audio.file_name ?? reply.audio.title ?? ""}`.trim();
    if (reply.voice) return "голосовое";
    if (reply.video_note) return "видеокружок";
    if (reply.video) return `видео ${reply.video.file_name ?? ""}`.trim();
    if (reply.animation) return "GIF";
    if (reply.document) return `файл ${reply.document.file_name ?? ""}`.trim();
    if (reply.photo) return photoHint ? `фото — ${photoHint}` : "фото";
    if (reply.sticker) return `стикер ${reply.sticker.emoji ?? ""}`.trim();
    if (reply.poll) return `опрос «${clip(reply.poll.question)}»`;
    return "";
  })();
  return [file && `[${file}]`, text].filter(Boolean).join(" ");
}

/**
 * Кто автор пересланного сообщения, одной строкой; пусто, если сообщение не пересланное.
 * Без этого пересланная реплика бота читалась агентом как слова человека (06.11.2026).
 */
export function forwardSummary(message) {
  return message?.forward_origin ? originName(message.forward_origin) : "";
}

/**
 * Чужое имя (человека, группы) для строки моста: без скобок, кавычек, запятых, точек с запятой и
 * переводов строки. Мост ставит его в «»: внутри кавычек — только имя, закрыть их и дописать
 * пометку (« , id 1, владелец») имя не может — первая имя «X, id <владелец>, владелец» выдавала
 * себя за владельца (независимая проверка, 27.12.2026).
 */
export function quotedName(value, limit = 64) {
  const text = String(value ?? "").replace(/[\[\]«»"„“”‘’'`,;\u0085\u2028\u2029]+/g, " ").replace(/[\s\u200b-\u200f\u2060\ufeff]+/g, " ").trim();
  return text.length > limit ? text.slice(0, limit).trim() : text;
}

/**
 * Кто пишет, одной строкой — для движка, которому Telegram не передаёт это полями (мост Codex).
 * Claude получает то же полями: user и user_id у плагина, user, userId и fromOwner у роутера.
 * Без этого агент не отличал владельца от гостя (16.12.2026). Владелец — id из 2FA; не задан —
 * о владельце ничего не сказано. Имя — в «» (quotedName): подделать пометку нельзя.
 */
export function senderLine(message, ownerId = "") {
  const from = message?.from;
  if (!from?.id) return "";
  const name = quotedName(from.username ? `@${from.username}` : [from.first_name, from.last_name].filter(Boolean).join(" "));
  const owner = ownerId ? (String(from.id) === String(ownerId) ? ", владелец" : ", не владелец") : "";
  return `[пишет ${name ? `«${name}», ` : ""}id ${from.id}${owner}]`;
}

/** Сообщение явно ко всем: «агенты», «все», «оба»… — продолжение разговора его не перехватывает. */
export const EVERYONE_RE = /(?<![\p{L}])(все|всем|всех|оба|обоим|обоих|агенты|агентам|агентов|боты|ботам|ботов|ребята|народ|everyone|everybody|guys)(?![\p{L}])/iu;

export function addressMessage(message, botUsername, { mentionPatterns = [], unaddressed = "all", names = null, recentBot = null } = {}) {
  const me = String(botUsername ?? "").toLowerCase();
  const mentions = messageMentions(message);
  const reply = message?.reply_to_message;
  const header = { mentions: mentions.map((m) => m.name) };
  const forwarded = forwardSummary(message);
  if (forwarded) header.forwarded_from = forwarded;
  let replyAuthor = null;
  if (reply) {
    const from = reply.from;
    replyAuthor = from?.is_bot ? String(from.username ?? from.id ?? "bot").toLowerCase() : "human";
    header.reply_to_message_id = String(reply.message_id ?? "");
    header.reply_to_author = replyAuthor;
    const quoted = replySummary(reply, 160, { photoHint: `посмотреть: chat_history с message_id ${reply.message_id}` });
    if (quoted) header.reply_quote = quoted;
  }
  const out = (answerable, reason, addressedTo, needsClaim = false) => ({ answerable, needsClaim, reason, header: { ...header, addressed_to: addressedTo } });
  if (message?.chat?.type === "private") return out(true, "личка", "me");

  const text = message?.text ?? message?.caption ?? "";
  const byPattern = (mentionPatterns ?? []).some((pat) => { try { return new RegExp(pat, "i").test(text); } catch { return false; } });
  if ((replyAuthor && replyAuthor === me) || mentions.some((m) => m.name === me) || byPattern) return out(true, "адресовано мне", "me");
  if (replyAuthor && replyAuthor !== "human") return out(false, "реплай на сообщение другого бота", `other:${replyAuthor}`);
  const otherBot = mentions.find((m) => m.bot);
  if (otherBot) return out(false, "упомянут другой бот", `other:${otherBot.name}`);
  if (replyAuthor === "human" || mentions.length) return out(false, "разговор людей", "other:human");
  // Имя в тексте. Если названы несколько ботов — адресат тот, кого назвали первым.
  if (names) {
    let first = { at: nameIndex(text, names.me ?? []), to: "me" };
    for (const [bot, aliases] of Object.entries(names.others ?? {})) {
      const at = nameIndex(text, aliases);
      if (at >= 0 && (first.at < 0 || at < first.at)) first = { at, to: `other:${bot}` };
    }
    if (first.at >= 0) return first.to === "me" ? out(true, "названо моё имя", "me") : out(false, "названо имя другого бота", first.to);
  }
  // Продолжение разговора: без адресата и без «всем» — тому боту, кто говорил последним
  // (в пределах окна, его считает роутер). Оба роутера видят один поток и решают одинаково.
  if (recentBot && !EVERYONE_RE.test(text)) {
    const who = String(recentBot).toLowerCase();
    return who === me ? out(true, "продолжение разговора со мной", "me") : out(false, "продолжение разговора с другим ботом", `other:${who}`);
  }
  const policy = UNADDRESSED_POLICIES.includes(unaddressed) ? unaddressed : "all";
  if (policy === "none") return out(false, "без адресата, отвечать не велено (none)", "everyone");
  if (policy === "first-responder") return out(true, "без адресата, отвечает первый", "everyone", true);
  return out(true, "без адресата, отвечать могут все", "everyone");
}
