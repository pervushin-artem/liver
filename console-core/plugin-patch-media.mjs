// Правки инструмента reply в server.ts Telegram-плагина Claude: подпись к файлу, видео, кружок,
// альбом и GIF анимацией. Якоря идут цепочкой — каждая правка ищет текст предыдущей, порядок
// задаёт patchPluginServer (корень правок — console-core/plugin-reply-patch.mjs;
// карта модулей — docs/ЧАТЫ.md, «Код правки плагина»).

import { applyEdits } from "./plugin-patch-edits.mjs";
import { SAFE_INPUT_ARGS } from "./media-input.mjs";
import { NOTE_EXTS } from "./video-note.mjs";
import { ANIMATION_EXTS, PHOTO_EXTS, VIDEO_EXTS } from "./telegram-chat-actions.mjs";

// --- Подпись к файлу -------------------------------------------------------------
// Плагин шлёт текст отдельным сообщением, а файлы следом, без подписи. Агент присылал
// длинный текст «пластом» и за ним голые скриншоты, и было непонятно, что к чему
// (06.11.2026). Правка: если к файлам приложен текст до 1024 знаков, он становится
// подписью первого файла — одно сообщение. Описание инструмента говорит об этом модели.
export const CAPTION_MARK = "agent-console: caption v1";
const CAPTION_EDITS = [
  ["        const chunks = chunk(text, limit, mode)\n",
    `        const chunks = chunk(text, limit, mode)\n        // ${CAPTION_MARK} (agent-console/console-core/plugin-reply-patch.mjs)\n        const captionFirst = files.length > 0 && text.trim() !== '' && text.length <= 1024\n`],
  ["          for (let i = 0; i < chunks.length; i++) {\n",
    "          for (let i = 0; i < (captionFirst ? 0 : chunks.length); i++) {\n"],
  ["            const sent = await bot.api.sendPhoto(chat_id, input, opts)\n",
    "            const sent = await bot.api.sendPhoto(chat_id, input, captionFirst && f === files[0] ? { ...(opts ?? {}), caption: text, ...(parseMode ? { parse_mode: parseMode } : {}) } : opts)\n"],
  ["            const sent = await bot.api.sendDocument(chat_id, input, opts)\n",
    "            const sent = await bot.api.sendDocument(chat_id, input, captionFirst && f === files[0] ? { ...(opts ?? {}), caption: text, ...(parseMode ? { parse_mode: parseMode } : {}) } : opts)\n"],
  ["files (absolute paths) to attach images or documents.'",
    "files (absolute paths) to attach images or documents. With files, a text up to 1024 chars is sent as the caption of the first file (one message). Several pictures, each with its own comment: call reply once per picture, then send the summary.'"],
];

/** Подпись к файлу. Все якоря или ничего: частичная правка сломала бы отправку. */
export function applyCaptionPatch(source) {
  if (source.includes(CAPTION_MARK)) return { text: source, state: "already" };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  let out = source;
  for (const [from, to] of CAPTION_EDITS) {
    const a = from.replaceAll("\n", eol);
    const at = out.indexOf(a);
    if (at < 0 || out.indexOf(a, at + 1) >= 0) return { text: source, state: "no-anchor" };
    out = out.slice(0, at) + to.replaceAll("\n", eol) + out.slice(at + a.length);
  }
  return { text: out, state: "patched" };
}

// --- Видео ---------------------------------------------------------------------
// Плагин шлёт всё, кроме картинок, документом: ролик в мобильном Telegram приходил
// файлом, который не посмотреть без скачивания (09.11.2026, монтажёр «Тестовки»).
// Правка — ВЫБОР агента, а не правило (оператор: «это опция, а не хардкод»): у reply
// параметр video для .mp4/.m4v/.mov: 'video' — видео с плеером прямо в чате (sendVideo);
// 'file' — документом; 'both' — видео и следом тот же файл документом, исходник без
// пережатия. Способы равноправны, «по умолчанию» в описании нет: агент выбирает по смыслу
// задачи (оператор: «у него набор инструментов и здравая логика»). Параметр не передан —
// код шлёт документом, как было, но описание просит выбирать каждый раз. Подпись — у
// видео. Telegram отклонил видео — уходит документ, и подпись переезжает к нему.
// v3 (11.11.2026): перед sendVideo ролик меряется ffprobe — width/height/duration — и
// получает обложку кадром ffmpeg до 320 px. Без размеров Telegram рисовал вертикальное
// видео 1080×1920 квадратом (монтажёр «Тестовки»). Та же логика у роутера чатов —
// claude-router/video-meta.mjs; здесь копия, потому что плагин — чужой процесс.
// v4: ffmpeg и ffprobe открывают только сами ролики (media-input.mjs).
// v5: ffprobe не запустился или не смог прочитать ролик — строка в журнал плагина
// (stderr, журнал MCP у Claude Code), а не молча видео без размеров.
// v6 (16.12.2026): ролик всё равно иногда приходил квадратом 0:00 — Telegram принимал его без
// размеров. Замер без размеров повторяется, а принятый без размеров ролик удаляется и уходит
// заново, один раз (как sendVideoChecked в claude-router/video-meta.mjs).
export const VIDEO_MARK = "agent-console: video v6";
const VIDEO_V5_MARK = "agent-console: video v5";
const VIDEO_V4_MARK = "agent-console: video v4";
const VIDEO_V3_MARK = "agent-console: video v3";
const VIDEO_V2_MARK = "agent-console: video v2";
const VIDEO_PROP_DESC = "How to send .mp4/.m4v/.mov files - choose each time by what the person needs: 'video' plays right in the chat (a clip to watch, a preview, a result to look at); 'file' is a document to download (a source for editing, a file to hand over); 'both' sends the video and then the same file in original quality (watch now and keep the original).";
const VIDEO_TOOL_NOTE = "For video files choose video=video, file or both by what the person needs.";
// Прежняя вставка v1 отличалась только текстами: обновляется заменой их на нынешние.
const VIDEO_V1_TO_CURRENT = [
  ["agent-console: video v1", VIDEO_V2_MARK],
  ["enum: ['file', 'video', 'both']", "enum: ['video', 'file', 'both']"],
  ["How .mp4/.m4v/.mov files are sent. 'file' (default): as a document. 'video': as a playable video right in the chat. 'both': the video and then the same file as a document (original quality). Pick what the task asks for.", VIDEO_PROP_DESC],
  ["Videos go as documents unless you pass video=video (playable in the chat) or video=both (video plus the original file).", VIDEO_TOOL_NOTE],
];
// Строка v2, которую v3 заменяет: вызов sendVideo без размеров.
const VIDEO_V2_SEND = "              const v = await bot.api.sendVideo(chat_id, input, { ...(opts ?? {}), ...cap, supports_streaming: true })";
const VIDEO_V3_SEND = [
  "              // Размеры и обложка: без width/height Telegram рисует вертикальное видео квадратом.",
  "              const media = await (async () => {",
  "                const out = { meta: {} as Record<string, number>, thumb: null as string | null }",
  "                try {",
  "                  const { spawnSync } = await import('node:child_process')",
  "                  const { tmpdir } = await import('node:os')",
  "                  const fsm = await import('node:fs')",
  "                  const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:stream_tags=rotate:stream_side_data=rotation:format=duration', '-of', 'json', f], { encoding: 'utf8', timeout: 30000, windowsHide: true })",
  "                  const data = JSON.parse(probe.stdout || '{}')",
  "                  const st = data.streams?.[0] ?? {}",
  "                  let w = Number(st.width), h = Number(st.height)",
  "                  const rot = Math.abs(Number(st.tags?.rotate ?? (st.side_data_list ?? []).find((d: any) => d?.rotation !== undefined)?.rotation ?? 0)) % 180",
  "                  if (rot === 90) [w, h] = [h, w]",
  "                  if (w > 0 && h > 0) Object.assign(out.meta, { width: Math.round(w), height: Math.round(h) })",
  "                  const dur = Number(data.format?.duration)",
  "                  if (dur > 0) out.meta.duration = Math.max(1, Math.round(dur))",
  "                  const thumbPath = tmpdir() + '/tg-thumb-' + process.pid + '-' + Date.now() + '.jpg'",
  "                  for (const at of dur > 1 ? ['1', '0'] : ['0']) {",
  "                    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-ss', at, '-i', f, '-frames:v', '1', '-vf', 'scale=320:320:force_original_aspect_ratio=decrease', '-q:v', '4', thumbPath], { timeout: 30000, windowsHide: true })",
  "                    if (r.status === 0 && fsm.existsSync(thumbPath)) { out.thumb = thumbPath; break }",
  "                  }",
  "                } catch (err) {",
  "                  process.stderr.write('telegram channel: video probe failed: ' + err + String.fromCharCode(10))",
  "                }",
  "                return out",
  "              })()",
  "              const v = await bot.api.sendVideo(chat_id, input, { ...(opts ?? {}), ...cap, ...media.meta, ...(media.thumb ? { thumbnail: new InputFile(media.thumb) } : {}), supports_streaming: true })",
  "              if (media.thumb) { try { (await import('node:fs')).unlinkSync(media.thumb) } catch {} }",
].join("\n");
const VIDEO_V2_TO_V3 = [[VIDEO_V2_MARK, VIDEO_V3_MARK], [VIDEO_V2_SEND, VIDEO_V3_SEND]];
const VIDEO_GUARD = SAFE_INPUT_ARGS.map((arg) => `'${arg}', `).join("");
const VIDEO_PROBE_LINE = "                  const data = JSON.parse(probe.stdout || '{}')";
const VIDEO_V4_TO_V5 = [
  [VIDEO_V4_MARK, VIDEO_V5_MARK],
  [VIDEO_PROBE_LINE, [
    "                  if (probe.error || probe.status !== 0) process.stderr.write('telegram channel: ffprobe failed: ' + String(probe.error ?? probe.stderr ?? probe.status).slice(0, 300) + String.fromCharCode(10))",
    VIDEO_PROBE_LINE,
  ].join("\n")],
];
const VIDEO_V5_SEND_FROM = [
  "              const media = await (async () => {",
].join("\n");
const VIDEO_V5_SEND_TO = "              const measure = async () => {";
const VIDEO_V5_TAIL_FROM = [
  "                return out",
  "              })()",
  "              const v = await bot.api.sendVideo(chat_id, input, { ...(opts ?? {}), ...cap, ...media.meta, ...(media.thumb ? { thumbnail: new InputFile(media.thumb) } : {}), supports_streaming: true })",
  "              if (media.thumb) { try { (await import('node:fs')).unlinkSync(media.thumb) } catch {} }",
].join("\n");
const VIDEO_V6_TAIL = [
  "                return out",
  "              }",
  "              const sendOnce = async () => {",
  "                let media = await measure()",
  "                if (!media.meta.width) {",
  "                  process.stderr.write('telegram channel: video probe gave no size, measuring again' + String.fromCharCode(10))",
  "                  media = await measure()",
  "                }",
  "                try {",
  "                  return await bot.api.sendVideo(chat_id, new InputFile(f), { ...(opts ?? {}), ...cap, ...media.meta, ...(media.thumb ? { thumbnail: new InputFile(media.thumb) } : {}), supports_streaming: true })",
  "                } finally {",
  "                  if (media.thumb) { try { (await import('node:fs')).unlinkSync(media.thumb) } catch {} }",
  "                }",
  "              }",
  "              // Принят без размеров — в чате квадрат 0:00: удалить и отправить заново, один раз.",
  "              const broken = (m: any) => Boolean(m?.video) && !(Number(m.video.duration) > 0 && Number(m.video.width) > 0 && Number(m.video.height) > 0)",
  "              let v = await sendOnce()",
  "              if (broken(v)) {",
  "                process.stderr.write('telegram channel: video arrived without size, resending: ' + JSON.stringify(v.video) + String.fromCharCode(10))",
  "                try { await bot.api.deleteMessage(chat_id, v.message_id) } catch (err) { process.stderr.write('telegram channel: deleteMessage failed: ' + err + String.fromCharCode(10)) }",
  "                v = await sendOnce()",
  "                if (broken(v)) process.stderr.write('telegram channel: the resent video has no size either' + String.fromCharCode(10))",
  "              }",
].join("\n");
const VIDEO_V5_TO_V6 = [[VIDEO_V5_MARK, VIDEO_MARK], [VIDEO_V5_SEND_FROM, VIDEO_V5_SEND_TO], [VIDEO_V5_TAIL_FROM, VIDEO_V6_TAIL]];
const VIDEO_V3_TO_V4 = [
  [VIDEO_V3_MARK, VIDEO_V4_MARK],
  ["spawnSync('ffprobe', ['-v', 'error', ", `spawnSync('ffprobe', ['-v', 'error', ${VIDEO_GUARD}`],
  ["'-ss', at, '-i', f, ", `'-ss', at, ${VIDEO_GUARD}'-i', f, `],
];
const VIDEO_EDITS = [
  ["Max 50MB each.',\n          },\n",
    [
      "Max 50MB each.',",
      "          },",
      "          video: {",
      "            type: 'string',",
      "            enum: ['video', 'file', 'both'],",
      `            description: ${JSON.stringify(VIDEO_PROP_DESC)},`,
      "          },",
      "",
    ].join("\n")],
  ["          } else {\n            const sent = await bot.api.sendDocument(chat_id, input, captionFirst",
    [
      `          } else if ((args.video === 'video' || args.video === 'both') && ${JSON.stringify(VIDEO_EXTS).replaceAll('"', "'").replaceAll(",", ", ")}.includes(ext)) {`,
      `            // ${VIDEO_V3_MARK} (agent-console/console-core/plugin-reply-patch.mjs)`,
      "            const cap = captionFirst && f === files[0] ? { caption: text, ...(parseMode ? { parse_mode: parseMode } : {}) } : {}",
      "            let videoSent = false",
      "            try {",
      VIDEO_V3_SEND,
      "              sentIds.push(v.message_id)",
      "              videoSent = true",
      "            } catch (err) {",
      "              process.stderr.write('telegram channel: sendVideo failed, sending as document: ' + err + '\\n')",
      "            }",
      "            if (!videoSent || args.video === 'both') {",
      "              const doc = await bot.api.sendDocument(chat_id, new InputFile(f), videoSent ? undefined : { ...(opts ?? {}), ...cap })",
      "              sentIds.push(doc.message_id)",
      "            }",
      "          } else {",
      "            const sent = await bot.api.sendDocument(chat_id, input, captionFirst",
    ].join("\n")],
  ["then send the summary.'",
    `then send the summary. ${VIDEO_TOOL_NOTE}'`],
];

/** Видео по выбору агента. Якоря — из правки подписи, поэтому идёт после неё; все якоря или ничего. */
// Прежние вставки обновляются цепочкой: v1 → v2 (тексты) → v3 (размеры и обложка) → v4
// (только сами ролики) → v5 (сбой замера — в журнал) → v6 (квадрат 0:00 переотправляется).
// Новая установка — v3 и тут же v4, v5, v6.
export function applyVideoPatch(source) {
  if (source.includes(VIDEO_MARK)) return { text: source, state: "already" };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const chain = [VIDEO_V2_TO_V3, VIDEO_V3_TO_V4, VIDEO_V4_TO_V5, VIDEO_V5_TO_V6];
  const steps = source.includes(VIDEO_V1_TO_CURRENT[0][0]) ? [VIDEO_V1_TO_CURRENT, ...chain]
    : source.includes(VIDEO_V2_MARK) ? chain
      : source.includes(VIDEO_V3_MARK) ? chain.slice(1)
        : source.includes(VIDEO_V4_MARK) ? chain.slice(2)
          : source.includes(VIDEO_V5_MARK) ? chain.slice(3) : [VIDEO_EDITS, ...chain.slice(1)];
  let out = source;
  for (const edits of steps) {
    for (const [from, to] of edits) {
      const a = from.replaceAll("\n", eol);
      const at = out.indexOf(a);
      if (at < 0 || out.indexOf(a, at + 1) >= 0) return { text: source, state: "no-anchor" };
      out = out.slice(0, at) + to.replaceAll("\n", eol) + out.slice(at + a.length);
    }
  }
  return { text: out, state: steps[0] === VIDEO_EDITS ? "patched" : "updated" };
}

// --- Кружок --------------------------------------------------------------------
// Четвёртый способ у параметра video: 'note' — ролик уходит видеосообщением (sendVideoNote).
// Квадрат, размер и формат делает console-core/video-note.mjs — тот же, что у роутера и
// моста Codex; скрипт передаёт лаунчер (AGENT_CONSOLE_VIDEO_NOTE_SCRIPT). Кружки собираются
// до первого сообщения: сбой (длиннее минуты, нет ffmpeg) — ошибка агенту, в чат не ушло
// ничего. Подписи у кружка в Telegram нет, поэтому текст уходит отдельным сообщением.
// Якоря — из правок подписи и видео, поэтому идёт после них; все якоря или ничего.
// v2: о кружке сказано и в указаниях сервера (instructions). Продолженный разговор видит
// описания инструментов такими, какими они были при его начале (13.12.2026: плагин отдавал
// video: note, а агент после перезапуска видел три прежних значения), указания же приходят
// заново при каждом подключении. Вызов с новым значением плагин принимает в любом случае.
export const NOTE_MARK = "agent-console: videonote v2";
const NOTE_V1_MARK = "agent-console: videonote v1";
const NOTE_V1_TO_V2 = [
  [NOTE_V1_MARK, NOTE_MARK],
  ["'reply accepts file paths (files: [\"/abs/path.png\"]) for attachments. ", "'reply accepts file paths (files: [\"/abs/path.png\"]) for attachments. To send a clip as a round video message (video note, «кружок»), pass video: \"note\" with the clip in files: the panel crops and re-encodes it, up to 60 seconds, text may be empty. This works even if the reply tool description you see does not list \"note\". "],
];
const NOTE_EXT_LIST = `[${NOTE_EXTS.map((ext) => `'${ext}'`).join(", ")}]`;
const NOTE_EDITS = [
  ["enum: ['video', 'file', 'both'],", "enum: ['video', 'file', 'both', 'note'],"],
  ["(watch now and keep the original).\"", "(watch now and keep the original); 'note' sends a round video message (video note, «кружок»): the panel crops the clip to a centered square and re-encodes it, and a clip the person sent you (.mp4, .mov, .webm, .gif) works too. Up to 60 seconds - cut or split a longer clip first. A round video has no caption: text goes as a separate message and may be empty.\""],
  ["        const captionFirst = files.length > 0 && text.trim() !== '' && text.length <= 1024\n", `        // ${NOTE_V1_MARK} (agent-console/console-core/plugin-reply-patch.mjs)
        const agentConsoleNotes = new Map<string, { bytes: Buffer; length: number; duration: number }>()
        if (args.video === 'note') {
          const script = process.env.AGENT_CONSOLE_VIDEO_NOTE_SCRIPT
          if (!script) throw new Error('round video messages are not available: restart the agent from the panel')
          const { execFile } = await import('node:child_process')
          const { tmpdir } = await import('node:os')
          const fsm = await import('node:fs')
          for (const f of files) {
            if (!${NOTE_EXT_LIST}.includes(extname(f).toLowerCase()) || agentConsoleNotes.has(f)) continue
            const dir = fsm.mkdtempSync(join(tmpdir(), 'tg-note-'))
            try {
              const target = join(dir, 'note.mp4')
              const out = await new Promise<string>((ok, fail) => execFile('node', [script, f, target],
                { timeout: 240000, windowsHide: true }, (e, stdout) => (e ? fail(e) : ok(String(stdout)))))
              const note = JSON.parse(out)
              if (!note.ok) throw new Error(String(note.error))
              agentConsoleNotes.set(f, { bytes: fsm.readFileSync(target), length: note.length, duration: note.duration })
            } finally { fsm.rmSync(dir, { recursive: true, force: true }) }
          }
          if (!agentConsoleNotes.size) throw new Error('video=note: there is no video in files')
        }
        const captionFirst = files.length > 0 && !agentConsoleNotes.has(files[0]) && text.trim() !== '' && text.length <= 1024
`],
  ["i < (captionFirst ? 0 : chunks.length)", "i < (captionFirst || (agentConsoleNotes.size > 0 && text.trim() === '') ? 0 : chunks.length)"],
  ["          if (PHOTO_EXTS.has(ext)) {\n", `          const agentConsoleNote = agentConsoleNotes.get(f)
          if (agentConsoleNote) {
            const sent = await bot.api.sendVideoNote(chat_id, new InputFile(agentConsoleNote.bytes, 'note.mp4'), { ...(opts ?? {}), length: agentConsoleNote.length, duration: agentConsoleNote.duration })
            sentIds.push(sent.message_id)
          } else if (PHOTO_EXTS.has(ext)) {
`],
];

export function applyNotePatch(source) {
  if (source.includes(NOTE_MARK)) return { text: source, state: "already" };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  let out = source;
  const update = source.includes(NOTE_V1_MARK);
  for (const [from, to] of update ? NOTE_V1_TO_V2 : [...NOTE_EDITS, ...NOTE_V1_TO_V2]) {
    const parts = out.split(from.replaceAll("\n", eol));
    if (parts.length !== 2) return { text: source, state: "no-anchor" };
    out = parts.join(to.replaceAll("\n", eol));
  }
  return { text: out, state: update ? "updated" : "patched" };
}

// --- Альбом --------------------------------------------------------------------
// Плагин слал каждую картинку отдельным сообщением: серию из 16 обложек агент склеивал
// в коллаж, лишь бы не засыпать чат (14.11.2026, Художник «Тестовки»). Telegram умеет
// альбом — до 10 фото одним сообщением (sendMediaGroup). Правка: картинки, идущие в files
// ПОДРЯД, уходят альбомом (по 10, хвост из одной — одиночным фото); порядок файлов
// сохраняется, подпись (caption v1) — у первой картинки альбома. Telegram явно отклонил
// альбом (GrammyError) — эти картинки уходят по одной, как раньше; обрыв сети — ошибка
// наружу без повтора, иначе альбом мог бы прийти дважды. Та же логика у роутера чатов
// и Codex-моста.
export const ALBUM_MARK = "agent-console: album v1";
const ALBUM_TOOL_NOTE = "Several pictures in files go as one album message (up to 10 per album) - send a series of images that way instead of a collage or one by one.";
const ALBUM_EDITS = [
  ["        for (const f of files) {\n          const ext = extname(f).toLowerCase()\n",
    [
      `        // ${ALBUM_MARK} (agent-console/console-core/plugin-reply-patch.mjs)`,
      "        const albumStart = new Map<number, string[]>()",
      "        {",
      "          let run: number[] = []",
      "          const flush = () => {",
      "            for (let k = 0; k < run.length; k += 10) {",
      "              const part = run.slice(k, k + 10)",
      "              if (part.length > 1) albumStart.set(part[0], part.map(j => files[j]))",
      "            }",
      "            run = []",
      "          }",
      "          files.forEach((f, j) => { if (PHOTO_EXTS.has(extname(f).toLowerCase())) run.push(j); else flush() })",
      "          flush()",
      "        }",
      "        let albumSkip = 0",
      "        for (const [fileIndex, f] of files.entries()) {",
      "          if (albumSkip > 0) { albumSkip--; continue }",
      "          const albumFiles = albumStart.get(fileIndex)",
      "          if (albumFiles) {",
      "            try {",
      "              const msgs = await bot.api.sendMediaGroup(chat_id, albumFiles.map((p, k) => ({",
      "                type: 'photo' as const,",
      "                media: new InputFile(p),",
      "                ...(captionFirst && fileIndex === 0 && k === 0 ? { caption: text, ...(parseMode ? { parse_mode: parseMode } : {}) } : {}),",
      "              })), reply_to != null && replyMode !== 'off' ? { reply_parameters: { message_id: reply_to } } : undefined)",
      "              for (const m of msgs) sentIds.push(m.message_id)",
      "              albumSkip = albumFiles.length - 1",
      "              continue",
      "            } catch (err) {",
      "              if (!(err instanceof GrammyError)) throw err",
      "              process.stderr.write('telegram channel: sendMediaGroup rejected, sending one by one: ' + err + String.fromCharCode(10))",
      "            }",
      "          }",
      "          const ext = extname(f).toLowerCase()",
      "",
    ].join("\n")],
  ["by what the person needs.'",
    `by what the person needs. ${ALBUM_TOOL_NOTE}'`],
];

/** Альбом. Якоря — из правок подписи и видео, поэтому идёт после них; все якоря или ничего. */
export function applyAlbumPatch(source) {
  if (source.includes(ALBUM_MARK)) return { text: source, state: "already" };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  let out = source;
  for (const [from, to] of ALBUM_EDITS) {
    const a = from.replaceAll("\n", eol);
    const at = out.indexOf(a);
    if (at < 0 || out.indexOf(a, at + 1) >= 0) return { text: source, state: "no-anchor" };
    out = out.slice(0, at) + to.replaceAll("\n", eol) + out.slice(at + a.length);
  }
  return { text: out, state: "patched" };
}

// --- GIF анимацией ---------------------------------------------------------------
// Плагин слал .gif через sendPhoto, и в чате оставался один первый кадр. Как у роутера и моста
// Codex: GIF уходит sendAnimation, фото — только картинки PHOTO_EXTS (в альбом GIF не входит:
// sendMediaGroup анимаций не берёт). Списки пишутся в плагин из console-core/telegram-chat-actions.mjs.
// Якорь ветки — из правки кружка, поэтому идёт после неё; все якоря или ничего.
export const ANIMATION_MARK = "agent-console: animation v1";
const extList = (exts) => `[${exts.map((ext) => `'${ext}'`).join(", ")}]`;
const ANIMATION_EDITS = [
  ["const PHOTO_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp'])\n", [
    `// ${ANIMATION_MARK} (agent-console/console-core/plugin-reply-patch.mjs)`,
    `const PHOTO_EXTS = new Set(${extList(PHOTO_EXTS)})`,
    `const agentConsoleAnimationExts = new Set(${extList(ANIMATION_EXTS)})`,
    "",
  ].join("\n")],
  ["          } else if (PHOTO_EXTS.has(ext)) {\n", [
    "          } else if (agentConsoleAnimationExts.has(ext)) {",
    "            const sent = await bot.api.sendAnimation(chat_id, input, captionFirst && f === files[0] ? { ...(opts ?? {}), caption: text, ...(parseMode ? { parse_mode: parseMode } : {}) } : opts)",
    "            sentIds.push(sent.message_id)",
    "          } else if (PHOTO_EXTS.has(ext)) {",
    "",
  ].join("\n")],
  ["Images send as photos (inline preview); other types as documents.", "Images send as photos (inline preview), .gif as an animation; other types as documents."],
];

export function applyAnimationPatch(source) {
  if (source.includes(ANIMATION_MARK)) return { text: source, state: "already" };
  const text = applyEdits(source, ANIMATION_EDITS);
  return text === null ? { text: source, state: "no-anchor" } : { text, state: "patched" };
}
