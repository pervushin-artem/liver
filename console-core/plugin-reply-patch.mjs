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

import { CHAT_HISTORY_DESCRIPTION, CHAT_HISTORY_PROPERTIES } from "./chat-log.mjs";
import { POLL_DESCRIPTION, POLL_PROPERTIES, STOP_POLL_DESCRIPTION } from "./telegram-poll.mjs";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { writeFileAtomic } from "./fsutil.mjs";
import { availableLanguages, translator } from "./i18n.mjs";
import { SAFE_INPUT_ARGS } from "./media-input.mjs";
import { NOTE_EXTS } from "./video-note.mjs";
import { ANIMATION_EXTS, PHOTO_EXTS, VIDEO_EXTS } from "./telegram-chat-actions.mjs";
import { describePermission } from "./permission-summary.mjs";
import { serviceText } from "./service-text.mjs";

import { isMain } from "./platform/is-main.mjs";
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

// --- Голосовые -----------------------------------------------------------------
// В общем режиме голосовое приходило агенту пометкой «(voice message)»: скачать и
// расшифровать его агент должен был сам, а умели не все (роутер чатов и мост Codex
// расшифровывают сами). Правка: голосовое, аудио и видеокружок скачиваются в inbox и
// расшифровываются на этом компьютере тем же transcribe_voice.py; текст идёт следом за
// пометкой, как у роутера. Скрипт и Python лаунчер передаёт переменными
// AGENT_CONSOLE_VOICE_SCRIPT и AGENT_CONSOLE_PYTHON; нет скрипта — всё как раньше. Не
// вышло (нет faster-whisper, тишина, 3 минуты) — сообщение уходит без расшифровки, с
// путём к файлу, если он скачался.
// v3 (16.12.2026): язык расшифровки — язык панели (AGENT_CONSOLE_LANG), как у роутера и моста
// Codex, а не всегда русский; срок — 10 минут, как у них: 3 минуты не хватало длинному
// голосовому и тому, что ждёт очереди к общей на компьютер расшифровке.
// v4 (27.12.2026): расшифровка — через codex-bridge/transcribe-voice.mjs (тот же модуль, что
// у роутера и моста Codex), если лаунчер передал AGENT_CONSOLE_VOICE_NODE_SCRIPT; причина
// сбоя — из ответа команды. Без этой переменной — прежний transcribe_voice.py.
export const VOICE_MARK = "agent-console: voice v4";
const VOICE_V3_MARK = "agent-console: voice v3";
const VOICE_V3_TO_V4 = [
  [VOICE_V3_MARK, VOICE_MARK],
  ["    const script = process.env.AGENT_CONSOLE_VOICE_SCRIPT\n", "    const nodeScript = process.env.AGENT_CONSOLE_VOICE_NODE_SCRIPT\n    const script = nodeScript || process.env.AGENT_CONSOLE_VOICE_SCRIPT\n"],
  ["      const python = process.env.AGENT_CONSOLE_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')", "      const python = nodeScript ? 'node' : process.env.AGENT_CONSOLE_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')"],
  ["      return { path, text: String(JSON.parse(out).text ?? '').trim() }", "      const parsed = JSON.parse(out)\n      if (!String(parsed.text ?? '').trim() && parsed.error) throw new Error(String(parsed.error))\n      return { path, text: String(parsed.text ?? '').trim() }"],
];
const VOICE_V2_MARK = "agent-console: voice v2";
const VOICE_V1_MARK = "agent-console: voice v1";
// v2 (03.12.2026): текст для агента — тот же, что у роутера и моста Codex (voiceNote в
// codex-bridge/voice-transcriber.mjs): что это голосовое, что расшифровка автоматическая и
// может ошибаться, путь к файлу; при сбое — причина. Вставка v1 обновляется заменой строк.
const VOICE_V2_TO_V3 = [
  [VOICE_V2_MARK, VOICE_V3_MARK],
  ["execFile(python, [script, path!, '--language', 'ru'],", "execFile(python, [script, path!, '--language', /^[a-z]{2,3}$/.test(process.env.AGENT_CONSOLE_LANG ?? '') ? String(process.env.AGENT_CONSOLE_LANG) : 'ru'],"],
  ["        { timeout: 180000, windowsHide: true, env: { ...process.env, PYTHONUTF8: '1' } }", "        { timeout: 600000, windowsHide: true, env: { ...process.env, PYTHONUTF8: '1' } }"],
];
const VOICE_V1_TO_V2 = [
  [VOICE_V1_MARK, VOICE_V2_MARK],
  [`    } catch { return path ? { path, text: '' } : undefined }`, `    } catch (e) { return path ? { path, text: '', error: String((e as Error)?.message ?? e).split('\\n')[0].slice(0, 200) } : undefined }`],
  [`  if (agentConsoleVoice) text = text + (agentConsoleVoice.text ? '\\n\\n[расшифровка голосового, сделана на этом компьютере]\\n' + agentConsoleVoice.text : '\\n\\n[расшифровать не вышло]') + '\\n[файл: ' + agentConsoleVoice.path + ']'`, `  if (agentConsoleVoice) text = text + '\\n\\n' + (agentConsoleVoice.text ? '[голосовое сообщение — ниже расшифровка, сделанная на этом компьютере автоматически: в словах, именах и числах она может ошибаться. Если что-то неясно или важно, переслушай файл или уточни у отправителя. Файл: ' + agentConsoleVoice.path + ']\\n' + agentConsoleVoice.text : '[голосовое сообщение — расшифровать не вышло' + (agentConsoleVoice.error ? ' (' + agentConsoleVoice.error + ')' : '') + '. Послушай его другим способом или попроси отправителя написать текстом. Файл: ' + agentConsoleVoice.path + ']')`],
];
const VOICE_EDITS = [
  ["  const imagePath = downloadImage ? await downloadImage() : undefined\n",
    `  const imagePath = downloadImage ? await downloadImage() : undefined
  // ${VOICE_V2_MARK} (agent-console/console-core/plugin-reply-patch.mjs)
  const agentConsoleVoice = await (async () => {
    const script = process.env.AGENT_CONSOLE_VOICE_SCRIPT
    if (!script || !attachment || !['voice', 'audio', 'video_note'].includes(attachment.kind)) return undefined
    let path: string | undefined
    try {
      const file = await bot.api.getFile(attachment.file_id)
      if (!file.file_path) return undefined
      const res = await fetch(\`https://api.telegram.org/file/bot\${TOKEN}/\${file.file_path}\`)
      if (!res.ok) return undefined
      const ext = (file.file_path.split('.').pop() ?? 'bin').replace(/[^a-zA-Z0-9]/g, '') || 'bin'
      path = join(INBOX_DIR, \`\${Date.now()}-voice.\${ext}\`)
      mkdirSync(INBOX_DIR, { recursive: true })
      writeFileSync(path, Buffer.from(await res.arrayBuffer()))
      const { execFile } = await import('child_process')
      const python = process.env.AGENT_CONSOLE_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
      const out = await new Promise<string>((ok, fail) => execFile(python, [script, path!, '--language', 'ru'],
        { timeout: 180000, windowsHide: true, env: { ...process.env, PYTHONUTF8: '1' } }, (e, stdout) => (e ? fail(e) : ok(String(stdout)))))
      return { path, text: String(JSON.parse(out).text ?? '').trim() }
    } catch (e) { return path ? { path, text: '', error: String((e as Error)?.message ?? e).split('\\n')[0].slice(0, 200) } : undefined }
  })()
  // Текст — в text, а не в строку content: её держит вставка inbound.
  if (agentConsoleVoice) text = text + '\\n\\n' + (agentConsoleVoice.text ? '[голосовое сообщение — ниже расшифровка, сделанная на этом компьютере автоматически: в словах, именах и числах она может ошибаться. Если что-то неясно или важно, переслушай файл или уточни у отправителя. Файл: ' + agentConsoleVoice.path + ']\\n' + agentConsoleVoice.text : '[голосовое сообщение — расшифровать не вышло' + (agentConsoleVoice.error ? ' (' + agentConsoleVoice.error + ')' : '') + '. Послушай его другим способом или попроси отправителя написать текстом. Файл: ' + agentConsoleVoice.path + ']')
`],
];

/** Расшифровка голосовых: якорь один и только один, иначе файл не трогается. */
export function applyVoicePatch(source) {
  if (source.includes(VOICE_MARK)) return { text: source, state: "already" };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const steps = source.includes(VOICE_V1_MARK) ? [VOICE_V1_TO_V2, VOICE_V2_TO_V3, VOICE_V3_TO_V4]
    : source.includes(VOICE_V2_MARK) ? [VOICE_V2_TO_V3, VOICE_V3_TO_V4]
      : source.includes(VOICE_V3_MARK) ? [VOICE_V3_TO_V4] : [VOICE_EDITS, VOICE_V2_TO_V3, VOICE_V3_TO_V4];
  let out = source;
  for (const edits of steps) {
    for (const [from, to] of edits) {
      const a = from.replaceAll("\n", eol);
      const at = out.indexOf(a);
      if (at < 0 || out.indexOf(a, at + 1) >= 0) return { text: source, state: "no-anchor" };
      out = out.slice(0, at) + to.replaceAll("\n", eol) + out.slice(at + a.length);
    }
  }
  return { text: out, state: steps[0] === VOICE_EDITS ? "patched" : "upgraded" };
}

// --- Ролики: лист кадров и сам файл ----------------------------------------------
// Кружок, видео, GIF и видео-стикер плагин отдавал агенту без картинки — только номером
// файла. Как у роутера и моста Codex (console-core/motion-note.mjs): ролик скачивается в
// inbox, панель собирает из него лист 9 кадров, и агенту уходит пометка с путями к листу
// и к самому ролику — кадры смотрит по умолчанию, ролик открывает, когда нужна деталь.
// Скрипт передаёт лаунчер (AGENT_CONSOLE_MOTION_SCRIPT); нет скрипта, больше 20 МБ, сбой —
// сообщение уходит как раньше.
export const MOTION_MARK = "agent-console: motion v1";
const MOTION_ANCHOR = "  const imagePath = downloadImage ? await downloadImage() : undefined\n";
const MOTION_BLOCK = `  // ${MOTION_MARK} (agent-console/console-core/plugin-reply-patch.mjs)
  const agentConsoleMotion = await (async () => {
    const script = process.env.AGENT_CONSOLE_MOTION_SCRIPT
    // GIF плагин принимает обработчиком документа: ролик узнаётся по ctx.message.animation.
    const moving = ['animation', 'video', 'video_note'].includes(attachment?.kind ?? '') || (attachment?.kind === 'document' && !!ctx.message?.animation)
      || (attachment?.kind === 'sticker' && ctx.message?.sticker?.is_video === true)
    if (!script || !attachment || !moving || Number(attachment.size ?? 0) > 20 * 1024 * 1024) return undefined
    try {
      const file = await bot.api.getFile(attachment.file_id)
      if (!file.file_path) return undefined
      const res = await fetch(\`https://api.telegram.org/file/bot\${TOKEN}/\${file.file_path}\`)
      if (!res.ok) return undefined
      const ext = (file.file_path.split('.').pop() ?? 'mp4').replace(/[^a-zA-Z0-9]/g, '') || 'mp4'
      const clip = join(INBOX_DIR, \`\${Date.now()}-\${attachment.kind}.\${ext}\`)
      mkdirSync(INBOX_DIR, { recursive: true })
      writeFileSync(clip, Buffer.from(await res.arrayBuffer()))
      const { execFile } = await import('child_process')
      const out = await new Promise<string>((ok, fail) => execFile('node', [script, clip],
        { timeout: 90000, windowsHide: true }, (e, stdout) => (e ? fail(e) : ok(String(stdout)))))
      return String(JSON.parse(out).note ?? '') || undefined
    } catch { return undefined }
  })()
  if (agentConsoleMotion) text = text + '\\n\\n' + agentConsoleMotion
`;

/** Ролики. Якорь один и только один, иначе файл не трогается. */
export function applyMotionPatch(source) {
  if (source.includes(MOTION_MARK)) return { text: source, state: "already" };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const anchor = MOTION_ANCHOR.replaceAll("\n", eol);
  const parts = source.split(anchor);
  if (parts.length !== 2) return { text: source, state: "no-anchor" };
  return { text: parts.join(MOTION_BLOCK.replaceAll("\n", eol) + anchor), state: "patched" };
}

// --- Запрос разрешения: на языке панели и со сроком ответа -----------------------
// Запрос разрешения плагин слал по-английски одной строкой «Permission: Grep» — непонятно,
// о чём он, — и ждал сколько угодно: ночью агент простоял 7,5 часа, пока владелец спал
// (03.12.2026). Правка:
// - сообщение на языке панели (AGENT_CONSOLE_LANG ставит лаунчер; словарь —
//   locales/<язык>/permission.json, вшивается в плагин при правке): что агент хочет
//   сделать (описание от Claude Code) и что будет без ответа; кнопки «Подробнее»,
//   «Разрешить», «Отказать»;
// - нет ответа за 10 минут (AGENT_CONSOLE_PERMISSION_TIMEOUT_MS) — плагин закрывает запрос
//   сам. Текст отказа канал не передаёт, поэтому памятка агента (agent-guide.md) объясняет:
//   отказ без ответа в чате — это «нет ответа оператора», а не «нет»; агент продолжает
//   другими задачами и спрашивает снова сообщением. Кнопки в чате меняются на пояснение.
//   Ответ текстом «yes xxxxx» снимает запрос из ожидания, как и кнопка.
// Так же поступает роутер чатов (claude-router/permission-relay.mjs).
// v4 (04.12.2026): вместо английского описания инструмента — строка человеческими словами,
// что агент хочет сделать и почему спрашивает (console-core/permission-summary.mjs, функция
// вшивается текстом). Владелец: «эти окна должны объяснять, что ты делаешь и почему возник
// такой вопрос». Имя инструмента — последней строкой, параметры — по «Подробнее».
// v5 (26.12.2026): заголовок вопроса — с пометкой «⚙️ Панель:» (console-core/service-text.mjs):
// вопрос пишет панель, а не агент, и человек должен это видеть. Код вставки тот же, что у v4,
// поэтому v4 обновляется на месте: метка и строка вшитого словаря (upgradeInPlace).
// v6 (28.12.2026): строки вопроса обрезаются clipText ядра (console-core/telegram-text.mjs,
// вшивается рядом текстом): прежняя обрезка могла разрезать эмодзи, и Telegram отклонял
// вопрос целиком. v4 и v5 обновляются на месте: вшитые функции вопроса заменяются нынешними.
export const PERMISSION_MARK = "agent-console: permission v6";
const PERMISSION_V5_MARK = "agent-console: permission v5";
const PERMISSION_V4_MARK = "agent-console: permission v4";
const PERMISSION_V3_MARK = "agent-console: permission v3";
const PERMISSION_KEYS = ["title", "action", "reason", "tool_line", "no_answer_hint", "timeout_note", "more", "allow", "deny", "allowed", "denied", "closed", "params",
  "here", "do_command", "do_read", "do_write", "do_edit", "do_grep", "do_glob", "do_fetch", "do_search", "do_agent", "do_mcp", "do_other",
  "why_command", "why_edit", "why_network", "why_rules", "why_outside"];

/** Словарь вопроса о разрешении для плагина: { ru: {...}, en: {...} } из locales. Заголовок — с пометкой панели. */
export function permissionDictionary() {
  const out = {};
  for (const { id } of availableLanguages()) {
    const t = translator(id);
    out[id] = Object.fromEntries(PERMISSION_KEYS.map((k) => [k, k === "title" ? serviceText(t("permission.title"), t) : t(`permission.${k}`)]));
  }
  return out;
}

const T = (key, params = "") => `\${agentConsolePermT('${key}'${params ? `, ${params}` : ""})}`;

/** Начало вставки: словарь, переводчик и срок — общие у v3 и v4. */
const permissionHead = (mark, dictionary) => `const pendingPermissions = new Map<string, { tool_name: string; description: string; input_preview: string }>()
// ${mark} (agent-console/console-core/plugin-reply-patch.mjs)
const agentConsolePermDict: Record<string, Record<string, string>> = ${JSON.stringify(dictionary)}
const agentConsolePermT = (key: string, params: Record<string, string | number> = {}): string => {
  const d = agentConsolePermDict[process.env.AGENT_CONSOLE_LANG ?? ''] ?? agentConsolePermDict.en ?? {}
  return String(d[key] ?? key).replace(/\\{(\\w+)\\}/g, (m, k) => (k in params ? String(params[k]) : m))
}
const agentConsolePermMs = Number(process.env.AGENT_CONSOLE_PERMISSION_TIMEOUT_MS) || 600000
const agentConsolePermMinutes = Math.max(1, Math.round(agentConsolePermMs / 60000))
`;

const permissionTimer = (message) => `    pendingPermissions.set(request_id, { tool_name, description, input_preview })
    const agentConsolePermSent: Array<[string, number]> = []
    const agentConsolePermTimer = setTimeout(() => {
      if (!pendingPermissions.has(request_id)) return
      pendingPermissions.delete(request_id)
      void mcp.notification({ method: 'notifications/claude/channel/permission', params: { request_id, behavior: 'deny' } })
      for (const [chat, id] of agentConsolePermSent) {
        void bot.api.editMessageText(chat, id, \`${message}\`).catch(() => {})
      }
    }, agentConsolePermMs)
    ;(agentConsolePermTimer as { unref?: () => void }).unref?.()
`;

const PERMISSION_COMMON_EDITS = [
  ["      void bot.api.sendMessage(chat_id, text, { reply_markup: keyboard }).catch(e => {\n",
    "      void bot.api.sendMessage(chat_id, text, { reply_markup: keyboard }).then(m => { agentConsolePermSent.push([chat_id, m.message_id]) }).catch(e => {\n"],
  ["  if (permMatch) {\n",
    "  if (permMatch) {\n    pendingPermissions.delete(permMatch[2]!.toLowerCase())\n"],
];
const PERMISSION_BUTTON_EDITS = [
  ["      .text('See more', `perm:more:${request_id}`)\n      .text('✅ Allow', `perm:allow:${request_id}`)\n      .text('❌ Deny', `perm:deny:${request_id}`)\n",
    "      .text(agentConsolePermT('more'), `perm:more:${request_id}`)\n      .text(agentConsolePermT('allow'), `perm:allow:${request_id}`)\n      .text(agentConsolePermT('deny'), `perm:deny:${request_id}`)\n"],
  ["      .text('✅ Allow', `perm:allow:${request_id}`)\n      .text('❌ Deny', `perm:deny:${request_id}`)\n    await ctx.editMessageText(expanded",
    "      .text(agentConsolePermT('allow'), `perm:allow:${request_id}`)\n      .text(agentConsolePermT('deny'), `perm:deny:${request_id}`)\n    await ctx.editMessageText(expanded"],
  ["      await ctx.answerCallbackQuery({ text: 'Details no longer available.' }).catch(() => {})\n",
    "      await ctx.answerCallbackQuery({ text: agentConsolePermT('closed') }).catch(() => {})\n"],
  ["  const label = behavior === 'allow' ? '✅ Allowed' : '❌ Denied'\n",
    "  const label = behavior === 'allow' ? agentConsolePermT('allowed') : agentConsolePermT('denied')\n"],
];

// Текст функции — с концами строк LF, как в репозитории: при выписке с CRLF (Windows) вставка
// иначе несла бы \r\n внутрь файла плагина с LF, и следующие правки ошибались бы в концах строк.
// Функции вопроса: описание действия, обрезка ядра и текст вопроса. Кончается строкой «}»
// функции agentConsolePermText — по ней upgradeInPlace находит конец прежней вставки.
const DESCRIBE_HEAD = "const agentConsoleDescribe = ";
const PERM_TEXT_HEAD = "const agentConsolePermText = ";
function permissionSummary() {
  return DESCRIBE_HEAD + describePermission.toString().replaceAll("\r\n", "\n") + "\n"
    + textModuleIife("agentConsolePermClip") + "\n"
    + "const agentConsolePermDirs = [process.env.AGENT_PROJECT_DIR, process.env.AGENT_PROJECT_DATA_DIR].filter(Boolean) as string[]\n"
    + PERM_TEXT_HEAD + "(tool_name: string, input_preview: string): string => {\n"
    + "  const s = agentConsoleDescribe(tool_name, input_preview, agentConsolePermDirs, agentConsolePermT, agentConsolePermClip.clipText)\n"
    + "  return [agentConsolePermT('title'), agentConsolePermT('action', { action: s.action }), agentConsolePermT('reason', { reason: s.reason }), agentConsolePermT('tool_line', { tool: tool_name })].join('\\n')\n"
    + "}\n";
}

function permissionEdits(dictionary) {
  const summary = permissionSummary();
  return [
    ["const pendingPermissions = new Map<string, { tool_name: string; description: string; input_preview: string }>()\n",
      permissionHead(PERMISSION_MARK, dictionary) + summary],
    ["    pendingPermissions.set(request_id, { tool_name, description, input_preview })\n",
      permissionTimer(`\${agentConsolePermText(tool_name, input_preview)}\\n\\n${T("timeout_note", "{ minutes: agentConsolePermMinutes }")}`)],
    ...PERMISSION_COMMON_EDITS,
    ["    const text = `🔐 Permission: ${tool_name}`\n",
      `    const text = \`\${agentConsolePermText(tool_name, input_preview)}\\n\\n${T("no_answer_hint", "{ minutes: agentConsolePermMinutes }")}\`\n`],
    PERMISSION_BUTTON_EDITS[0],
    PERMISSION_BUTTON_EDITS[1],
    ["      `🔐 Permission: ${tool_name}\\n\\n` +\n",
      "      `${agentConsolePermText(tool_name, input_preview)}\\n\\n` +\n"],
    ["      `tool_name: ${tool_name}\\n` +\n      `description: ${description}\\n` +\n      `input_preview:\\n${prettyInput}`\n",
      `      \`${T("params")}:\\n\${prettyInput}\`\n`],
    PERMISSION_BUTTON_EDITS[2],
    PERMISSION_BUTTON_EDITS[3],
  ];
}

// Третья версия вставки (03.12.2026): описание инструмента от Claude Code. Снимается перед
// новой; словарь в ней — тот, что был вшит при правке: он и берётся из самого плагина.
function permissionEditsV3(dictionary) {
  return [
    ["const pendingPermissions = new Map<string, { tool_name: string; description: string; input_preview: string }>()\n",
      permissionHead(PERMISSION_V3_MARK, dictionary)],
    ["    pendingPermissions.set(request_id, { tool_name, description, input_preview })\n",
      permissionTimer(`${T("title", "{ tool: tool_name }")}\\n\${description.slice(0, 500)}\\n\\n${T("timeout_note", "{ minutes: agentConsolePermMinutes }")}`)],
    ...PERMISSION_COMMON_EDITS,
    ["    const text = `🔐 Permission: ${tool_name}`\n",
      `    const text = \`${T("title", "{ tool: tool_name }")}\\n\${description.slice(0, 500)}\\n\\n${T("no_answer_hint", "{ minutes: agentConsolePermMinutes }")}\`\n`],
    PERMISSION_BUTTON_EDITS[0],
    PERMISSION_BUTTON_EDITS[1],
    ["      `🔐 Permission: ${tool_name}\\n\\n` +\n",
      `      \`${T("title", "{ tool: tool_name }")}\\n\\n\` +\n`],
    ["      `tool_name: ${tool_name}\\n` +\n      `description: ${description}\\n` +\n      `input_preview:\\n${prettyInput}`\n",
      `      \`${T("tool")}: \${tool_name}\\n\` +\n      \`${T("what")}: \${description}\\n\` +\n      \`${T("params")}:\\n\${prettyInput}\`\n`],
    PERMISSION_BUTTON_EDITS[2],
    PERMISSION_BUTTON_EDITS[3],
  ];
}
/** Словарь, вшитый в плагин прежней вставкой; нет — нынешний. */
function embeddedDictionary(source) {
  const m = /const agentConsolePermDict: Record<string, Record<string, string>> = (.*)\r?\n/.exec(source);
  try { return m ? JSON.parse(m[1]) : permissionDictionary(); } catch { return permissionDictionary(); }
}

// Вторая версия вставки (03.12.2026, только по-русски): снимается перед новой.
const PERMISSION_V2_MARK = "agent-console: permission v2";
const PERMISSION_TITLE = "🔐 Агент просит разрешение: ";
const PERMISSION_TIMEOUT_NOTE = "⏱ Ответа не было 10 минут: агенту передано «нет ответа оператора», он продолжает другими задачами и спросит снова в чате.";

const PERMISSION_V2_EDITS = [
  ["    pendingPermissions.set(request_id, { tool_name, description, input_preview })\n",
    `    pendingPermissions.set(request_id, { tool_name, description, input_preview })
    // ${PERMISSION_V2_MARK} (agent-console/console-core/plugin-reply-patch.mjs)
    const agentConsolePermSent: Array<[string, number]> = []
    const agentConsolePermTimer = setTimeout(() => {
      if (!pendingPermissions.has(request_id)) return
      pendingPermissions.delete(request_id)
      void mcp.notification({ method: 'notifications/claude/channel/permission', params: { request_id, behavior: 'deny' } })
      for (const [chat, id] of agentConsolePermSent) {
        void bot.api.editMessageText(chat, id, \`${PERMISSION_TITLE}\${tool_name}\\n\${description.slice(0, 500)}\\n\\n${PERMISSION_TIMEOUT_NOTE}\`).catch(() => {})
      }
    }, Number(process.env.AGENT_CONSOLE_PERMISSION_TIMEOUT_MS) || 600000)
    ;(agentConsolePermTimer as { unref?: () => void }).unref?.()
`],
  ["      void bot.api.sendMessage(chat_id, text, { reply_markup: keyboard }).catch(e => {\n",
    "      void bot.api.sendMessage(chat_id, text, { reply_markup: keyboard }).then(m => { agentConsolePermSent.push([chat_id, m.message_id]) }).catch(e => {\n"],
  ["  if (permMatch) {\n",
    "  if (permMatch) {\n    pendingPermissions.delete(permMatch[2]!.toLowerCase())\n"],
  ["    const text = `🔐 Permission: ${tool_name}`\n",
    `    const text = \`${PERMISSION_TITLE}\${tool_name}\\n\${description.slice(0, 500)}\\n\\nНет ответа 10 минут — агент продолжит другими задачами.\`\n`],
  ["      .text('See more', `perm:more:${request_id}`)\n      .text('✅ Allow', `perm:allow:${request_id}`)\n      .text('❌ Deny', `perm:deny:${request_id}`)\n",
    "      .text('Подробнее', `perm:more:${request_id}`)\n      .text('✅ Разрешить', `perm:allow:${request_id}`)\n      .text('❌ Отказать', `perm:deny:${request_id}`)\n"],
  ["      .text('✅ Allow', `perm:allow:${request_id}`)\n      .text('❌ Deny', `perm:deny:${request_id}`)\n    await ctx.editMessageText(expanded",
    "      .text('✅ Разрешить', `perm:allow:${request_id}`)\n      .text('❌ Отказать', `perm:deny:${request_id}`)\n    await ctx.editMessageText(expanded"],
  ["      `🔐 Permission: ${tool_name}\\n\\n` +\n",
    `      \`${PERMISSION_TITLE}\${tool_name}\\n\\n\` +\n`],
  ["      `tool_name: ${tool_name}\\n` +\n      `description: ${description}\\n` +\n      `input_preview:\\n${prettyInput}`\n",
    "      `Инструмент: ${tool_name}\\n` +\n      `Что делает: ${description}\\n` +\n      `Параметры:\\n${prettyInput}`\n"],
  ["      await ctx.answerCallbackQuery({ text: 'Details no longer available.' }).catch(() => {})\n",
    "      await ctx.answerCallbackQuery({ text: 'Запрос уже закрыт.' }).catch(() => {})\n"],
  ["  const label = behavior === 'allow' ? '✅ Allowed' : '❌ Denied'\n",
    "  const label = behavior === 'allow' ? '✅ Разрешено' : '❌ Отказано'\n"],
];

// Первая версия вставки (03.12.2026, только срок ответа, английские кнопки) успела попасть
// в плагин: перед новой она снимается — каждая её правка заменяется обратно на исходный текст.
const PERMISSION_V1_MARK = "agent-console: permission timeout v1";
const PERMISSION_V1_EDITS = [
  ["    pendingPermissions.set(request_id, { tool_name, description, input_preview })\n",
    `    pendingPermissions.set(request_id, { tool_name, description, input_preview })
    // ${PERMISSION_V1_MARK} (agent-console/console-core/plugin-reply-patch.mjs)
    const agentConsolePermSent: Array<[string, number]> = []
    const agentConsolePermTimer = setTimeout(() => {
      if (!pendingPermissions.has(request_id)) return
      pendingPermissions.delete(request_id)
      void mcp.notification({ method: 'notifications/claude/channel/permission', params: { request_id, behavior: 'deny' } })
      for (const [chat, id] of agentConsolePermSent) {
        void bot.api.editMessageText(chat, id, \`🔐 Permission: \${tool_name}\\n\\n⏱ Ответа оператора не было 10 минут: агенту передано «нет ответа оператора», он продолжает другими задачами и спросит снова в чате.\`).catch(() => {})
      }
    }, Number(process.env.AGENT_CONSOLE_PERMISSION_TIMEOUT_MS) || 600000)
    ;(agentConsolePermTimer as { unref?: () => void }).unref?.()
`],
  PERMISSION_V2_EDITS[1],
  PERMISSION_V2_EDITS[2],
];

/** Каждая правка: якорь ровно один, иначе исходный текст и состояние no-anchor. */
function applyEdits(source, edits, { reverse = false } = {}) {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  let out = source;
  for (const pair of edits) {
    const [from, to] = (reverse ? [pair[1], pair[0]] : pair).map((s) => s.replaceAll("\n", eol));
    const at = out.indexOf(from);
    if (at < 0 || out.indexOf(from, at + 1) >= 0) return null;
    out = out.slice(0, at) + to + out.slice(at + from.length);
  }
  return out;
}

// v4 и v5 → нынешняя: остальной код вставки тот же — меняются метка, строка словаря и функции
// вопроса (от DESCRIBE_HEAD до конца agentConsolePermText). Снимать вставку целиком правками
// назад нельзя надёжно: в v4 текст describePermission мог попасть с CRLF (выписка на Windows),
// поэтому функции находятся по началу и концу, а не по тексту.
const DICT_LINE = /(const agentConsolePermDict: Record<string, Record<string, string>> = ).*/g;
/** Где в файле функции вопроса: [начало, конец) или null, если их не одна или вид чужой. */
function summarySpan(source) {
  const start = source.indexOf(DESCRIBE_HEAD);
  if (start < 0 || source.indexOf(DESCRIBE_HEAD, start + 1) >= 0) return null;
  const textAt = source.indexOf(PERM_TEXT_HEAD, start);
  if (textAt < 0) return null;
  // Конец строк — любой: в v4 текст describePermission мог прийти с CRLF в файл с LF.
  const close = /\r?\n\}\r?\n/.exec(source.slice(textAt));
  if (!close || !source.slice(start, textAt).includes("const agentConsolePermDirs") || source.slice(textAt, textAt + close.index).split("\n").length > 4) return null;
  return [start, textAt + close.index + close[0].length];
}

/** Функции вопроса — нынешние (с концами строк файла); null — их не найти. */
function withCurrentSummary(source) {
  const span = summarySpan(source);
  if (!span) return null;
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  return source.slice(0, span[0]) + permissionSummary().replaceAll("\n", eol) + source.slice(span[1]);
}

function upgradeInPlace(source, oldMark, dictionary) {
  if (source.split(oldMark).length !== 2 || [...source.matchAll(DICT_LINE)].length !== 1) return null;
  const text = withCurrentSummary(source);
  if (text === null) return null;
  return text.replace(oldMark, PERMISSION_MARK).replace(DICT_LINE, (_, head) => head + JSON.stringify(dictionary));
}

/** Прежние версии вставки, новые первыми: [метка, правки или (плагин) => правки]. Тесты собирают из них старый плагин. */
export const PERMISSION_OLD = [[PERMISSION_V3_MARK, (source) => permissionEditsV3(embeddedDictionary(source))], [PERMISSION_V2_MARK, PERMISSION_V2_EDITS], [PERMISSION_V1_MARK, PERMISSION_V1_EDITS]];

/**
 * Запрос разрешения на языке панели и со сроком ответа. Прежняя версия вставки снимается
 * (её правки заменяются обратно на исходный текст), затем ставится новая. dictionary —
 * тексты по языкам (permissionDictionary), в тестах — свои.
 */
export function applyPermissionPatch(source, { dictionary = permissionDictionary() } = {}) {
  if (source.includes(PERMISSION_MARK)) {
    // Метка та же, а модуль ядра (обрезка) или describePermission изменились — функции вопроса
    // заменяются: иначе в плагине остались бы две разные копии ядра.
    const text = withCurrentSummary(source);
    if (text === null) return { text: source, state: "no-anchor" };
    return { text, state: text === source ? "already" : "updated" };
  }
  const inPlace = [PERMISSION_V5_MARK, PERMISSION_V4_MARK].find((mark) => source.includes(mark));
  if (inPlace) {
    const text = upgradeInPlace(source, inPlace, dictionary);
    return text === null ? { text: source, state: "no-anchor" } : { text, state: "updated" };
  }
  let base = source;
  for (const [mark, edits] of PERMISSION_OLD) {
    if (!base.includes(mark)) continue;
    base = applyEdits(base, typeof edits === "function" ? edits(base) : edits, { reverse: true });
    if (base === null) return { text: source, state: "no-anchor" };
  }
  const out = applyEdits(base, permissionEdits(dictionary));
  if (out === null) return { text: source, state: "no-anchor" };
  return { text: out, state: base === source ? "patched" : "updated" };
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

// --- Кто писал, кроме владельца ---------------------------------------------------
// Таймер панели, письмо коллеге или расписание Claude Code, заведённые по просьбе участника
// группы, сработали бы позже как поручение владельца. Плагин знает отправителя каждого
// сообщения: сообщение не владельца, прошедшее проверку доступа, он дописывает в подписанный
// журнал агента (console-core/foreign-log.mjs), а таймеры, письма и расписания, заведённые
// вскоре после него, получают пометку «кто был рядом». Это пометка, не запрет: владельцу
// ничего не отказывается. Модуль — по пути от лаунчера (AGENT_CONSOLE_FOREIGN_LOG_MODULE);
// нет его или он сломан — журнала нет, пометок нет, сообщения доходят как всегда.
export const FOREIGN_LOG_MARK = "agent-console: foreign log v1";
const FOREIGN_LOG_EDITS = [
  ["writeFileSync(PID_FILE, String(process.pid))\n", `writeFileSync(PID_FILE, String(process.pid))
// ${FOREIGN_LOG_MARK} (agent-console/console-core/plugin-reply-patch.mjs)
const agentConsoleForeign: any = await (async () => {
  const file = process.env.AGENT_CONSOLE_FOREIGN_LOG_MODULE
  if (!file) return undefined
  try {
    const { pathToFileURL } = await import('node:url')
    const mod = await import(pathToFileURL(file).href)
    return mod.createForeignLog({ stateDir: STATE_DIR, log: (m: string) => process.stderr.write('telegram channel: ' + m + '\\n') })
  } catch (err) {
    process.stderr.write('telegram channel: foreign log is off: ' + err + '\\n')
    return undefined
  }
})()
`],
  ["  const chat_id = String(ctx.chat!.id)\n", `  const chat_id = String(ctx.chat!.id)
  try {
    agentConsoleForeign?.inbound({ chatId: chat_id, chatType: String(ctx.chat?.type ?? ''), chatTitle: String((ctx.chat as any)?.title ?? ''),
      senderId: String(from.id), senderName: String(from.username ?? [from.first_name, from.last_name].filter(Boolean).join(' ')) })
  } catch {}
`],
];

export function applyForeignLogPatch(source) {
  if (source.includes(FOREIGN_LOG_MARK)) return { text: source, state: "already" };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  let out = source;
  for (const [from, to] of FOREIGN_LOG_EDITS) {
    const parts = out.split(from.replaceAll("\n", eol));
    if (parts.length !== 2) return { text: source, state: "no-anchor" };
    out = parts.join(to.replaceAll("\n", eol));
  }
  return { text: out, state: "patched" };
}

// --- Группы, где бот есть, но не разрешены -------------------------------------------
// Сообщение из группы без записи в groups плагин отбрасывает, как всегда, но отмечает группу в
// <каталог состояния>/seen-groups.json (console-core/seen-groups.mjs): веб-панель показывает её в
// карточке доступа, и владелец разрешает её кнопкой — под код 2FA. Модуль — по пути от лаунчера
// (AGENT_CONSOLE_SEEN_GROUPS_MODULE); нет его или он сломан — отметок нет, остальное как всегда.
export const SEEN_GROUPS_MARK = "agent-console: seen groups v1";
const SEEN_GROUPS_EDITS = [
  ["function gate(ctx: Context): GateResult {\n", `// ${SEEN_GROUPS_MARK} (agent-console/console-core/plugin-reply-patch.mjs)
const agentConsoleSeenGroups: any = await (async () => {
  const file = process.env.AGENT_CONSOLE_SEEN_GROUPS_MODULE
  if (!file) return undefined
  try {
    const { pathToFileURL } = await import('node:url')
    return await import(pathToFileURL(file).href)
  } catch (err) {
    process.stderr.write('telegram channel: seen groups are off: ' + err + '\\n')
    return undefined
  }
})()
function gate(ctx: Context): GateResult {
`],
  ["    if (!policy) return { action: 'drop' }\n", `    if (!policy) {
      try {
        agentConsoleSeenGroups?.noteSeenGroup(STATE_DIR, { chatId: groupId, title: String((ctx.chat as any)?.title ?? '') },
          { log: (m: string) => process.stderr.write('telegram channel: ' + m + '\\n') })
      } catch {}
      return { action: 'drop' }
    }
`],
];

export function applySeenGroupsPatch(source) {
  if (source.includes(SEEN_GROUPS_MARK)) return { text: source, state: "already" };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  let out = source;
  for (const [from, to] of SEEN_GROUPS_EDITS) {
    const parts = out.split(from.replaceAll("\n", eol));
    if (parts.length !== 2) return { text: source, state: "no-anchor" };
    out = parts.join(to.replaceAll("\n", eol));
  }
  return { text: out, state: "patched" };
}

// --- Агент занят, человек ждёт ------------------------------------------------------
// Сообщение в личке ждёт дольше двух минут, а агент всё это время в одном ходе и в чат не
// написал — плагин один раз пишет за него с пометкой панели: сообщение получено, агент занят,
// компьютер можно забрать Ctrl+Esc (console-core/busy-notice.mjs; занятость — по снимку
// супервизора, прочитанное посреди хода — отметка MCP-сервера компьютера). Модуль — по пути от
// лаунчера (AGENT_CONSOLE_BUSY_NOTICE_MODULE); нет его или он сломан — плагин работает как прежде.
// Входящее — после проверки доступа и перехвата ответа на запрос разрешения.
export const BUSY_MARK = "agent-console: busy v1";
const BUSY_EDITS = [
  ["let botUsername = ''\n", `let botUsername = ''
// ${BUSY_MARK} (agent-console/console-core/plugin-reply-patch.mjs)
const agentConsoleBusy: any = await (async () => {
  const file = process.env.AGENT_CONSOLE_BUSY_NOTICE_MODULE
  if (!file) return undefined
  try {
    const { pathToFileURL } = await import('node:url')
    const mod = await import(pathToFileURL(file).href)
    return mod.createPluginBusyNotice({ stateDir: STATE_DIR, send: (chatId: string, text: string) => bot.api.sendMessage(chatId, text),
      log: (m: string) => process.stderr.write('telegram channel: ' + m + '\\n') })
  } catch (err) {
    process.stderr.write('telegram channel: busy notice is off: ' + err + '\\n')
    return undefined
  }
})()
bot.api.config.use(async (prev, method, payload, signal) => {
  const res = await prev(method, payload, signal)
  if (res.ok) { try { agentConsoleBusy?.called(method, payload) } catch { /* занятость — подсказка: её сбой ответ не трогает */ } }
  return res
})
`],
  ["  // Typing indicator — signals \"processing\" until we reply (or ~5s elapses).\n", `  try { agentConsoleBusy?.received(ctx.message) } catch { /* занятость — подсказка: её сбой доставку не держит */ }
  // Typing indicator — signals "processing" until we reply (or ~5s elapses).
`],
];

export function applyBusyPatch(source) {
  if (source.includes(BUSY_MARK)) return { text: source, state: "already" };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  let out = source;
  for (const [from, to] of BUSY_EDITS) {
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

// Пауза по требованию Telegram (24.11.2026). На 429 Telegram отвечает «повторите через N
// секунд», и каждый запрос раньше срока продлевает запрет. Цикл опроса плагина ждал
// 1…15 с при запрете в 32 с и не выходил из него никогда: только что заведённый бот не
// слышал сообщений, пока цикл не разорвали. Правка — ждать не меньше retry_after.
export const FLOOD_MARK = "agent-console: flood wait v1";
const FLOOD_ANCHOR = "      const delay = Math.min(1000 * attempt, 15000)\n";
const FLOOD_INSERT = [
  `      // ${FLOOD_MARK} (agent-console/console-core/plugin-reply-patch.mjs)`,
  "      const floodWait = err instanceof GrammyError && err.error_code === 429 ? Number(err.parameters?.retry_after ?? 0) : 0",
  "      const delay = Math.max(Math.min(1000 * attempt, 15000), Number.isFinite(floodWait) && floodWait > 0 ? (floodWait + 1) * 1000 : 0)",
  "",
].join("\n");

export function applyFloodPatch(source) {
  if (source.includes(FLOOD_MARK)) return { text: source, state: "already" };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const anchor = FLOOD_ANCHOR.replaceAll("\n", eol);
  const at = source.indexOf(anchor);
  if (at < 0 || source.indexOf(anchor, at + 1) >= 0) return { text: source, state: "no-anchor" };
  return { text: source.slice(0, at) + FLOOD_INSERT.replaceAll("\n", eol) + source.slice(at + anchor.length), state: "patched" };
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

// При 2FA плагин читает список доступа один раз за СВОЙ запуск, а сверен он при запуске
// агента: отдельно перезапущенный плагин взял бы непроверенный файл. Кто допущен — из
// окружения лаунчера (approved-access.mjs), из файла — только оформление ответов.
// Повреждённое значение роняет плагин: лучше молчать, чем пустить лишнего.
export const ACCESS_MARK = "agent-console: approved access v1";
const ACCESS_FROM = "      const a = readAccessFile()\n      if (a.dmPolicy === 'pairing') {\n";
const ACCESS_TO = [
  `      // ${ACCESS_MARK} (agent-console/console-core/plugin-reply-patch.mjs)`,
  "      const a: Access = { ...readAccessFile(), ...JSON.parse(process.env.TELEGRAM_APPROVED_ACCESS || '{}') }",
  "      if (a.dmPolicy === 'pairing') {",
  "",
].join("\n");

export function applyAccessPatch(source) {
  if (source.includes(ACCESS_MARK)) return { text: source, state: "already" };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const anchor = ACCESS_FROM.replaceAll("\n", eol);
  const parts = source.split(anchor);
  if (parts.length !== 2) return { text: source, state: "no-anchor" };
  return { text: parts.join(ACCESS_TO.replaceAll("\n", eol)), state: "patched" };
}

/** Все установленные копии server.ts плагина (кеш версий и копия маркетплейса). */
export function pluginServerFiles(home) {
  const base = join(home, ".claude", "plugins");
  const out = [];
  const cache = join(base, "cache", "claude-plugins-official", "telegram");
  if (existsSync(cache)) for (const v of readdirSync(cache)) out.push(join(cache, v, "server.ts"));
  out.push(join(base, "marketplaces", "claude-plugins-official", "external_plugins", "telegram", "server.ts"));
  return out.filter((p) => existsSync(p));
}

/**
 * В файле вставка того же вида, но новее, чем знает этот код (03.12.2026: ветка поставила
 * voice v2, а лаунчер из main не узнал её и вставил свою v1 рядом — плагин перестал
 * собираться, и агенты Claude не получали сообщений). Такую вставку старый код не трогает.
 */
export function hasNewerMark(source, mark) {
  const m = / v(\d+)$/.exec(mark);
  if (!m) return false;
  const family = mark.slice(0, m.index).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...source.matchAll(new RegExp(`${family} v(\\d+)`, "g"))].some((found) => Number(found[1]) > Number(m[1]));
}

const VERSIONED_MARKS = () => [CAPTION_MARK, VIDEO_MARK, NOTE_MARK, ALBUM_MARK, ANIMATION_MARK, FLOOD_MARK, ACCESS_MARK, VOICE_MARK, MOTION_MARK, PERMISSION_MARK, CHATLOG_MARK, ALWAYS_LOAD_MARK, EDIT_MARK, POLL_MARK, FOREIGN_LOG_MARK, SEEN_GROUPS_MARK, BUSY_MARK];

/** Одно и то же имя объявлено дважды — файл не соберётся. */
export function duplicateDeclarations(source) {
  const names = [...source.matchAll(/^\s*(?:const|let|function)\s+(agentConsole\w*)/gm)].map((m) => m[1]);
  return [...new Set(names.filter((name, i) => names.indexOf(name) !== i))];
}

// Каждая копия плагина — отдельно: не вышло записать одну (на Windows файл держит, например,
// антивирус и после всех повторов) — остальные копии всё равно дополняются, а про эту
// возвращается «error», и агент работает на прежней правке (27.12.2026).
export function patchPluginServer(home, { write = writeFileAtomic } = {}) {
  return pluginServerFiles(home).map((file) => {
    try { return patchOne(file, write); }
    catch (error) { return { file, state: `error: ${error?.code || error?.message || error} — файл не изменён` }; }
  });
}

function patchOne(file, write) {
  {
    const source = readFileSync(file, "utf8");
    const newer = VERSIONED_MARKS().filter((mark) => hasNewerMark(source, mark));
    if (newer.length) return { file, state: `newer: в файле вставки новее этой версии панели (${newer.join(", ")}) — не трогаю` };
    const reply = applyReplyPatch(source);
    const caption = applyCaptionPatch(reply.text);
    const video = applyVideoPatch(caption.text);
    const note = applyNotePatch(video.text);
    const album = applyAlbumPatch(note.text);
    const animation = applyAnimationPatch(album.text);
    const flood = applyFloodPatch(animation.text);
    const access = applyAccessPatch(flood.text);
    const inbound = applyInboundPatch(access.text);
    const voice = applyVoicePatch(inbound.text);
    const motion = applyMotionPatch(voice.text);
    const permission = applyPermissionPatch(motion.text);
    const chatlog = applyChatLogPatch(permission.text);
    const loaded0 = applyAlwaysLoadPatch(chatlog.text);
    const edit = applyEditPatch(loaded0.text);
    const poll = applyPollPatch(edit.text);
    const foreign = applyForeignLogPatch(poll.text);
    const seen = applySeenGroupsPatch(foreign.text);
    const busyPatch = applyBusyPatch(seen.text);
    // После подписи: её якорь — строка вызова chunk(), которую эта правка меняет.
    const split = applyTextSplitPatch(busyPatch.text);
    const loaded = { ...loaded0, text: split.text };
    // Последняя страховка: правка, после которой плагин не соберётся, не записывается.
    const twice = duplicateDeclarations(loaded.text).filter((name) => !duplicateDeclarations(source).includes(name));
    if (twice.length) return { file, state: `conflict: правка объявила бы дважды ${twice.join(", ")} — файл не изменён` };
    if (loaded.text !== source) write(file, loaded.text);
    return { file, state: `${reply.state}, caption ${caption.state}, video ${video.state}, videonote ${note.state}, album ${album.state}, animation ${animation.state}, flood ${flood.state}, access ${access.state}, inbound ${inbound.state}, voice ${voice.state}, motion ${motion.state}, permission ${permission.state}, chat log ${chatlog.state}, always load ${loaded.state}, edit ${edit.state}, poll ${poll.state}, foreign log ${foreign.state}, seen groups ${seen.state}, busy ${busyPatch.state}, text split ${split.state}` };
  }
}

// node console-core/plugin-reply-patch.mjs — то же из командной строки (зовёт лаунчер).
// Сравнивается полный путь, а не конец имени: у теста test-plugin-reply-patch.mjs конец тот
// же, и простой import в тесте правил настоящий плагин на машине (30.11.2026).
const realPath = (path) => { try { return realpathSync.native(path); } catch { return null; } };
if (isMain(import.meta.url)) {
  // AGENT_CONSOLE_PLUGIN_HOME — где искать плагин: тесты лаунчера уводят правку от
  // настоящего плагина владельца (до 03.12.2026 Test-AgentConfig.ps1 правил его копией из
  // ветки, ещё не прошедшей проверки).
  for (const r of patchPluginServer(process.env.AGENT_CONSOLE_PLUGIN_HOME || process.env.USERPROFILE || process.env.HOME || "")) {
    console.log(`${r.state}\t${r.file}`);
  }
}
