// Инструмент reply сессии чата: текст кусками, файлы, альбомы, видео и кружки (router-tools.mjs
// зовёт его по каналу инструментов; router.mjs — корень сборки).
import { fileKindOf } from "../console-core/telegram-chat-actions.mjs";
import { TELEGRAM_CAPTION_LIMIT, TELEGRAM_TEXT_LIMIT, chunkText } from "../console-core/telegram-text.mjs";
import { partialReplyText, telegramFileRejected, telegramNotSent } from "../console-core/telegram-delivery.mjs";
import { isNoteSource, videoNoteFromSnapshot } from "../console-core/video-note.mjs";
import { albumRuns } from "./album.mjs";
import { sendVideoChecked, videoMeta } from "./video-meta.mjs";

/** Зависимости — значения из объекта роутера; snapshotFor — снимок исходящего файла (router-tools.mjs). */
export function createReply(router, { snapshotFor }) {
  const { spec, store, tg, chatLog, loop, addressing, botUsername, panelT } = router;

  /** c — живое состояние чата, chat — chat.json, access — доступ на этот вызов. */
  async function reply(c, key, chat, access, args, ownMessage) {
    if (!c.turnAnswerable) return { error: "в этом ходе нет сообщений, адресованных тебе: отвечать не на что" };
    const text = String(args.text ?? "");
    const limitCheck = loop.checkReply(key);
    if (!limitCheck.ok) return { error: limitCheck.reason };
    if (args.reply_to !== undefined && args.reply_to !== null && args.reply_to !== "" && !ownMessage(args.reply_to)) {
      return { error: "reply_to — не сообщение этого чата" };
    }
    const replyTo = args.reply_to ? Number(args.reply_to) : undefined;
    const files = Array.isArray(args.files) ? args.files.map(String) : [];
    const snapshots = [];
    for (const f of files) snapshots.push(await snapshotFor(key, f));
    const limit = Math.max(1, Math.min(access.textChunkLimit ?? TELEGRAM_TEXT_LIMIT, TELEGRAM_TEXT_LIMIT));
    const parseMode = args.format === "markdownv2" ? "MarkdownV2" : undefined;
    const replyMode = access.replyToMode ?? "first";
    // Кружки собираются до первого сообщения: ролик длиннее минуты или без ffmpeg — ошибка
    // агенту, а в чат не ушло ничего.
    const notes = new Map();
    if (args.video === "note") {
      for (const snap of snapshots) {
        if (isNoteSource(snap.fileName)) notes.set(snap, await videoNoteFromSnapshot(snap, { ffmpeg: spec.ffmpeg ?? "ffmpeg", ffprobe: spec.ffprobe ?? "ffprobe" }));
      }
      if (!notes.size) return { error: "video: note — в files нет ни одного ролика" };
    }
    // Короткий текст при файлах — подпись первого файла, одно сообщение: иначе текст
    // уходил «пластом», а картинки следом без подписи (06.11.2026).
    // У кружка подписи в Telegram нет: текст уходит отдельным сообщением перед ним.
    const captionFirst = snapshots.length > 0 && !notes.has(snapshots[0]) && Boolean(text?.trim()) && text.length <= TELEGRAM_CAPTION_LIMIT;
    const chunks = text && !captionFirst ? chunkText(text, limit, access.chunkMode ?? "length", { markdownV2: Boolean(parseMode) }) : [];
    const sent = [];
    let failure = null;
    try {
      for (let n = 0; n < chunks.length; n++) {
        const threaded = replyTo !== undefined && replyMode !== "off" && (replyMode === "all" || n === 0);
        const r = await tg.call("sendMessage", { chat_id: chat.chatId, text: chunks[n], ...(threaded ? { reply_parameters: { message_id: replyTo } } : {}), ...(parseMode ? { parse_mode: parseMode } : {}) });
        sent.push(r.message_id);
      }
      // Альбом (14.11.2026): картинки подряд — одним сообщением, до 10 штук, порядок
      // файлов сохраняется. Telegram не принял сам альбом — эти картинки уходят по одной,
      // видео — документом; остальное — ошибка без повтора: сообщение могло дойти или другой
      // вид не поможет (telegramFileRejected, console-core/telegram-delivery.mjs).
      const albums = albumRuns(snapshots.map((s) => fileKindOf(s.fileName) === "photo"));
      for (let i = 0; i < snapshots.length; i++) {
        const snap = snapshots[i];
        const kind = fileKindOf(snap.fileName);
        const extra = replyTo !== undefined && replyMode !== "off" ? { reply_parameters: { message_id: replyTo } } : {};
        if (captionFirst && i === 0) Object.assign(extra, { caption: text }, parseMode ? { parse_mode: parseMode } : {});
        const albumSize = albums.get(i);
        if (albumSize) {
          try {
            const msgs = await tg.uploadAlbum(chat.chatId, snapshots.slice(i, i + albumSize), extra);
            for (const m of msgs) sent.push(m.message_id);
            i += albumSize - 1;
            continue;
          } catch (err) {
            if (!telegramFileRejected(err)) throw err;
            process.stderr.write(`router: альбом отклонён, шлю по одной: ${err}\n`);
          }
        }
        const note = notes.get(snap);
        if (note) {
          const v = await tg.upload("sendVideoNote", "video_note", chat.chatId, note, { ...extra, length: note.length, duration: note.duration });
          sent.push(v.message_id);
          continue;
        }
        if ((args.video === "video" || args.video === "both") && kind === "video") {
          // Ролик по выбору агента (09.11.2026): video — плеер прямо в чате, both — ещё и
          // исходник документом. Видео отклонено — уходит документ, подпись с ним.
          let videoSent = false;
          try {
            // Размеры и обложка: без width/height Telegram рисует вертикальное видео квадратом.
            const v = await sendVideoChecked({
              measure: () => videoMeta(snap.bytes, { ffmpeg: spec.ffmpeg ?? "ffmpeg", ffprobe: spec.ffprobe ?? "ffprobe" }),
              send: ({ meta, thumb }) => tg.upload("sendVideo", "video", chat.chatId, snap, { ...extra, ...meta, supports_streaming: true },
                thumb ? { thumbnail: { bytes: thumb, fileName: "thumb.jpg" } } : {}),
              remove: (id) => tg.call("deleteMessage", { chat_id: chat.chatId, message_id: id }),
              log: (line) => process.stderr.write(`router: ${line}\n`),
            });
            sent.push(v.message_id);
            videoSent = true;
          } catch (err) {
            if (!telegramFileRejected(err)) throw err;
            process.stderr.write(`router: sendVideo отклонён, шлю документом: ${err}\n`);
          }
          if (!videoSent || args.video === "both") {
            const d = await tg.upload("sendDocument", "document", chat.chatId, snap, videoSent ? {} : extra);
            sent.push(d.message_id);
          }
          continue;
        }
        // GIF — анимацией: sendPhoto оставил бы от него первый кадр (console-core/telegram-chat-actions.mjs).
        const [method, field] = kind === "photo" ? ["sendPhoto", "photo"] : kind === "animation" ? ["sendAnimation", "animation"] : ["sendDocument", "document"];
        const r = await tg.upload(method, field, chat.chatId, snap, extra);
        sent.push(r.message_id);
      }
    } catch (err) {
      failure = err;
      sent.push(...(err?.sentIds ?? []));
    }
    // Предел ответов и напоминание «ничего не отправлено» — о том, что ушло или могло дойти: отказ до
    // отправки — не ответ, а на неподтверждённом напоминание дало бы человеку тот же ответ дважды.
    if (sent.length || (failure && !telegramNotSent(failure))) {
      loop.noteReply(key);
      c.turnDelivered = true;
    }
    if (sent.length) {
      store.addOwned(key, { messages: sent });
      if (chat.kind === "grp") addressing.noteOwnReply(key);
      const body = text || `[файлы: ${snapshots.map((x) => x.fileName).join(", ")}]`;
      store.appendHistory(key, { id: String(sent[0]), ts: new Date().toISOString(), user: `@${botUsername} (ты)`, text: `${failure ? "[ушло не полностью] " : ""}${body}`.slice(0, 600) });
    }
    if (failure) return { error: partialReplyText(panelT, sent, failure) };
    const receipt = chatLog.receipt(chat.chatId, sent);
    return { text: `${sent.length === 1 ? `sent (id: ${sent[0]})` : `sent ${sent.length} parts (ids: ${sent.join(", ")})`}${receipt ? `\n${receipt}` : ""}` };
  }

  return { reply };
}
