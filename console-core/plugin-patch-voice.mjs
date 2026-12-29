// Правки входящих вложений в server.ts Telegram-плагина Claude: расшифровка голосовых и лист
// кадров ролика (корень правок — console-core/plugin-reply-patch.mjs;
// карта модулей — docs/ЧАТЫ.md, «Код правки плагина»).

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
