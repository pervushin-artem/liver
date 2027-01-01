// Очереди чатов роутера: обход чатов, подготовка вложений и голосовых, передача хода сессии,
// команды панели и мягкая остановка (router.mjs — корень сборки).
import { existsSync } from "node:fs";

import { MAX_MOTION_BYTES, SPOKEN_KINDS, prepareMotion } from "../console-core/motion-note.mjs";
import { readLanguage } from "../console-core/i18n.mjs";
import { setBounded } from "../console-core/bounded.mjs";
import { createChatControls } from "../console-core/chat-controls.mjs";
import { late } from "../console-core/wiring.mjs";
import { defaultPython, transcribeVoice, voiceNote } from "../codex-bridge/voice-transcriber.mjs";

/** Чем расшифровывать голосовые. Свой скрипт — только в тестах. */
// Расшифровки голосовых в памяти роутера нужны, пока голосовое ждёт в очереди (prepareItem):
// столько разом не ждёт никогда, а роутер живёт неделями и без предела копил бы текст каждого
// голосового. Вытесненное и пришедшее снова расшифровывается ещё раз — и только.
const VOICE_TRANSCRIPTS_LIMIT = 64;

function voiceOptions(spec, env) {
  if (spec.voiceScript && env.AGENT_CONSOLE_TEST !== "1") throw new Error("voiceScript в спецификации допустим только в тестах");
  return {
    python: spec.voicePython ?? (String(env.AGENT_CONSOLE_PYTHON ?? "").trim() || defaultPython()),
    // Проверка подставляет скрипт — тогда и whisper.cpp не ищется: только заглушка.
    ...(spec.voiceScript ? { script: spec.voiceScript, whisper: false } : {}),
    // Язык речи — язык панели: у владельца, выбравшего русский, это русский.
    language: readLanguage(env) ?? "ru",
    env,
  };
}

/** Зависимости — из объекта роутера: значения сразу, функции других модулей — при вызове (late). */
export function createQueue(router) {
  const { spec, env, store, log, runtime, chats, chatRouting, chatLog, loop, timers, busy, drainFile, retryMs: RETRY_MS, chatOf } = router;
  const { downloadInto, restoreAside, sendTurn, spawnChat, writeStatus } = late(router, "роутер чатов");
  // Как часто перечитывать с диска то, что могли поправить мимо роутера (chat-store.mjs, recheck).
  const recheckMs = Number(spec.recheckMs ?? 30_000);
  const controls = createChatControls({ dirOf: (key) => store.paths(key).control, log: log.warn, recheckMs });
  let recheckAt = Date.now() + recheckMs;

  // Мягкая остановка перед сном (router/stop.request): новые сообщения остаются у Telegram,
  // начатые ходы доводятся до конца, новые не начинаются. Что осталось в очереди, ждёт на
  // диске — служба увидит и сразу поднимет агента. Старая просьба новый запуск не трогает.
  function drain() {
    if (!runtime.draining) {
      if (!existsSync(drainFile)) return false;
      runtime.draining = true;
      log("мягкая остановка: новых сообщений не беру, начатые ходы довожу до конца");
      router.abort.abort();
    }
    for (const [key, c] of chats) {
      try { dequeueSent(c); } catch (e) { log.error(`чат ${key}: ${e.message}`); }
    }
    writeStatus();
    if (runtime.pollStopped && ![...chats.values()].some((c) => c.preparing || c.inTurn)) router.reportDrained();
    return true;
  }

  async function prepareItem(key, item) {
    if (item.motion && !item.imagePath && !item.motionTried) {
      item.motionTried = true;
      const size = Number(item.motion.size ?? 0);
      if (size <= MAX_MOTION_BYTES) {
        try {
          const clip = await downloadInto(key, item.motion.file_id);
          // Лист кадров — картинкой, сам ролик — путём в тексте (motion-note.mjs, как у плагина и Codex).
          const motion = await prepareMotion(clip, { ffmpeg: spec.ffmpeg ?? "ffmpeg", ffprobe: spec.ffprobe ?? "ffprobe" });
          if (motion.sheet) item.imagePath = motion.sheet;
          else log.warn(`кадры ролика не собраны — остаётся превью`);
          item.text = `${item.text}\n${motion.note}`;
        } catch (e) { log.error(`ролик не скачан: ${e.message}`); }
      }
    }
    if (item.photo && !item.imagePath) {
      try { item.imagePath = await downloadInto(key, item.photo.file_id); } catch (e) { log.error(`фото не скачано: ${e.message}`); }
    }
    // Голосовое и речь из кружка агент получает текстом, как у Codex и плагина; файл остаётся (download_attachment).
    const voice = item.attachment && SPOKEN_KINDS.includes(item.attachment.kind) ? item.attachment : null;
    if (voice && !item.voiceNote) {
      if (!transcripts.has(voice.file_id)) {
        // Не вышло — забыть, чтобы в следующий раз попробовать снова; но только свою запись:
        // вытесненную и заведённую заново для того же файла не трогать.
        const pending = transcribeAttachment(key, voice).then(({ note, failed }) => {
          if (failed && transcripts.get(voice.file_id) === pending) transcripts.delete(voice.file_id);
          return note;
        });
        setBounded(transcripts, voice.file_id, pending, transcriptsLimit);
      }
      item.voiceNote = await transcripts.get(voice.file_id);
      item.text = `${item.text}\n${item.voiceNote}`;
      chatLog.heard(item.chat.chatId, item.messageId, item.voiceNote);
    }
    return item;
  }

  // Готовые расшифровки — в памяти по номеру файла: сообщение из очереди перечитывается с
  // диска перед каждой попыткой, и занятый чат иначе расшифровывал бы одно голосовое снова.
  // Помнятся последние VOICE_TRANSCRIPTS_LIMIT (предел в тесте — spec.voiceTranscriptsLimit).
  const transcriptsLimit = Number(spec.voiceTranscriptsLimit ?? VOICE_TRANSCRIPTS_LIMIT);
  const transcripts = new Map();
  /** Расшифровка голосового: {note — текст для агента, failed — не вышло}. */
  async function transcribeAttachment(key, voice) {
    if (Number(voice.size ?? 0) > MAX_MOTION_BYTES) return { note: voiceNote({ error: "больше 20 МБ" }), failed: false };
    let path = "";
    try {
      path = await downloadInto(key, voice.file_id);
      const text = await transcribeVoice(path, voiceOptions(spec, env));
      log(`чат ${key}: голосовое расшифровано (${text.length} знаков)`);
      return { note: voiceNote({ text, path }), failed: false };
    } catch (e) {
      log.error(`чат ${key}: голосовое не расшифровано: ${e.message}`);
      return { note: voiceNote({ path, error: e.message }), failed: true };
    }
  }

  // Сбой одного чата (файл очереди, запуск сессии) остаётся в этом чате: он ждёт и
  // пробует снова, сообщения лежат в очереди. Раньше исключение завершало весь роутер.
  function chatFailed(key, error) {
    const c = chatOf(key);
    c.failures += 1;
    const wait = Math.min(RETRY_MS * 2 ** Math.min(c.failures - 1, 10), 60_000);
    c.retryAt = Date.now() + wait;
    log.error(`чат ${key}: сбой: ${error.message}; повтор через ${wait / 1000} с`);
  }

  // Убрать из очереди отправленное. Не удалилось — файл остаётся в c.sent: второй раз это
  // же сообщение в сессию не уйдёт, а удаление повторится.
  function dequeueSent(c) {
    for (const file of c.sent) {
      store.dequeue([{ file }]);
      c.sent.delete(file);
    }
  }

  // Картинки и ролики готовятся отдельно для каждого чата: долгая загрузка не держит
  // остальные. Пока она шла, всё могло измениться, поэтому условия проверяются заново.
  // Из очереди сообщения уходят только ПОСЛЕ передачи в сессию.
  async function deliver(key, ready) {
    const c = chatOf(key);
    c.preparing = true;
    try {
      const items = [];
      for (const it of ready) items.push(await prepareItem(key, it));
      if (runtime.stopping || runtime.draining || c.blocked || c.inTurn || loop.paused(key) || !sendTurn(key, items)) return;
      for (const i of items) c.sent.add(i.file);
      dequeueSent(c);
      c.failures = 0;
    } catch (e) {
      chatFailed(key, e);
    } finally {
      c.preparing = false;
    }
  }

  function dispatchChat(key) {
    const c = chatOf(key);
    if (c.blocked || c.preparing || Date.now() < c.retryAt) return;
    if (loop.paused(key)) return;
    dequeueSent(c);
    const all = store.queued(key);
    trimContext(all);
    // Ход начинает только сообщение, на которое можно отвечать; контекст ждёт его и
    // уходит вместе с ним, в порядке прихода.
    const queue = all.some((i) => !i.contextOnly) ? all : [];
    if (queue.length && !c.proc) {
      if (!runtime.treeReady) return; // следующий обход (router.mjs)
      const live = [...chats.values()].filter((x) => x.proc).length;
      if (live < chatRouting.maxLiveChats) spawnChat(key);
      return;
    }
    if (c.proc && !c.inTurn && queue.length) {
      const ready = loop.ready(key, queue);
      if (ready.length) void deliver(key, ready);
      return;
    }
    if (c.proc && !c.inTurn && !queue.length && Date.now() - c.lastActivity > chatRouting.idleMinutes * 60_000) {
      log(`чат ${key}: засыпает после ${chatRouting.idleMinutes} мин простоя`);
      c.proc.end();
    }
  }

  async function dispatch() {
    if (runtime.stopping || drain()) return;
    if (Date.now() >= recheckAt) { store.recheck(); recheckAt = Date.now() + recheckMs; }
    try { restoreAside(); } catch (e) { log.error(`отложенные сообщения: ${e.message}`); }
    try {
      timers.poll();
      const keys = store.listKeys();
      for (const { key, action } of controls.take(keys)) {
        try { handleControl(key, action); } catch (e) { chatFailed(key, e); }
      }
      for (const key of keys) {
        try { dispatchChat(key); } catch (e) { chatFailed(key, e); }
      }
      busy.tick().catch((e) => log.error(`занятость: ${e.message}`));
      writeStatus();
    } catch (e) {
      log.error(`обход чатов: ${e.message}`);
    }
  }

  const CONTEXT_KEEP = 50;
  function trimContext(items) {
    const context = items.filter((i) => i.contextOnly);
    if (context.length > CONTEXT_KEEP) store.dequeue(context.slice(0, context.length - CONTEXT_KEEP));
  }

  /** Команда панели чату; перечень действий — console-core/chat-controls.mjs. */
  function handleControl(key, action) {
    const c = chatOf(key);
    log(`чат ${key}: команда панели ${action}`);
    switch (action) {
      case "stop":
        if (c.proc) { if (c.inTurn) c.stopAfterTurn = true; else c.proc.end(); }
        break;
      case "restart":
        c.blocked = null;
        c.crashes = [];
        store.patchState(key, { blocked: null });
        if (c.proc) { if (c.inTurn) c.stopAfterTurn = true; else c.proc.end(); }
        break;
      case "reset-context":
        if (c.proc) { if (c.inTurn) c.stopAfterTurn = true; else c.proc.end(); }
        store.resetSession(key);
        store.patchState(key, { started: false });
        break;
      case "resume-loop":
        loop.resume(key);
        break;
    }
  }

  return { dispatch };
}
