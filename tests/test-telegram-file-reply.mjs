import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  deliverPendingFiles,
  executeTelegramFileReply,
  shouldRetryPhotoAsDocument,
  TELEGRAM_FILE_REPLY_TOOL,
  telegramDeliveryMayBeUncertain,
  telegramReplyMessageId,
} from "../codex-bridge/telegram-file-reply.mjs";

let failed = 0;
let passed = 0;
const here = dirname(fileURLToPath(import.meta.url));
const bridgeSource = await readFile(join(here, "..", "codex-bridge", "bridge.mjs"), "utf8");

function check(name, condition, details = "") {
  if (condition) {
    passed++;
    console.log(`  OK   ${name}`);
  } else {
    failed++;
    console.log(`  ПРОВАЛ ${name}${details ? `: ${details}` : ""}`);
  }
}

async function rejects(name, action, pattern) {
  try {
    await action();
    check(name, false, "ожидался отказ");
  } catch (error) {
    check(name, pattern.test(String(error?.message || error)), String(error?.message || error));
  }
}

const fileA = resolve("C:/bridge-outbox/article-a.png");
const fileB = resolve("C:/bridge-outbox/article-b.pdf");

function freshContext() {
  return {
    id: "turn-1",
    threadId: "thread-1",
    chatId: "chat-1",
    replyTo: 41,
    suppressDelivery: false,
    deliveredFiles: new Set(),
    deliveryResults: new Map(),
    deliveryResultsByFile: new Map(),
    uncertainDeliveryFiles: new Map(),
    deliveryChain: Promise.resolve(),
    midTurnFileReplyUsed: false,
  };
}

function params(arguments_, extra = {}) {
  return {
    threadId: "thread-1",
    turnId: "turn-1",
    callId: "call-1",
    namespace: null,
    tool: "TelegramFileReply",
    arguments: arguments_,
    ...extra,
  };
}

console.log("Контракт dynamic tool:");
check("инструмент сразу видим модели", TELEGRAM_FILE_REPLY_TOOL.deferLoading !== true);
check("ровно один filePath", TELEGRAM_FILE_REPLY_TOOL.inputSchema?.properties?.filePath?.type === "string");
check("подпись обязательна", TELEGRAM_FILE_REPLY_TOOL.inputSchema?.required?.includes("caption"));
check("ключ идемпотентности обязателен", TELEGRAM_FILE_REPLY_TOOL.inputSchema?.required?.includes("idempotencyKey"));
check("лишние поля запрещены", TELEGRAM_FILE_REPLY_TOOL.inputSchema?.additionalProperties === false);
check(
  "app-server включает experimental API",
  /capabilities:\s*\{\s*experimentalApi:\s*true,\s*requestAttestation:\s*false,/s.test(bridgeSource),
);
check(
  "инструмент среди инструментов панели, а в thread/start его нет",
  /const panelTools = \[TELEGRAM_FILE_REPLY_TOOL, TELEGRAM_ALBUM_REPLY_TOOL,/.test(bridgeSource) && !/dynamicTools,/.test(bridgeSource),
);
check(
  "вызов привязан к точному имени инструмента",
  /name === TELEGRAM_FILE_REPLY_TOOL\.name/.test(bridgeSource) && /panelTools\.some\(\(tool\) => tool\.name === name\)/.test(bridgeSource),
);
check(
  "mid-turn tool ограничен outbox-валидатором",
  /validateFile:\s*\(requestedPath\)\s*=>\s*validateOutboundFile\(requestedPath,\s*null(,\s*dirs)?\)/.test(bridgeSource),
);
// Сам multipart — общий клиент (console-core/telegram-api.mjs); исполнением проверяет test-telegram-upload.mjs.
check("caption включается в multipart", /\(caption \? \{ caption \} : \{\}\)/.test(bridgeSource) && /tg\.upload\(method, fieldName, chatId, preparedFile, extra, attachments\)/.test(bridgeSource));
check(
  "после mid-turn доставки автогенерации не утекают в финал",
  /implicitGeneratedFiles\s*=\s*context\.midTurnFileReplyUsed\s*\?\s*\[\]\s*:\s*\[\.\.\.context\.generatedFiles\]/.test(bridgeSource),
);
check(
  "finalize получает множество уже доставленных файлов",
  /context\.threadId,\s*context\.deliveredFiles,\s*context\.uncertainDeliveryFiles,\s*context\.id,\s*(context\.dirs,\s*)?\)/s.test(bridgeSource),
);
check("числовой Telegram reply id принимается", telegramReplyMessageId(42) === 42);
check("scheduled synthetic reply id отбрасывается", telegramReplyMessageId("schedule-cron-1") === null);
check(
  "явный Telegram 4xx разрешает document fallback",
  shouldRetryPhotoAsDocument(new Error("Telegram sendPhoto failed: Bad Request: PHOTO_INVALID_DIMENSIONS")),
);
check(
  "ambiguous transport failure запрещает повторную отправку",
  !shouldRetryPhotoAsDocument(new Error("fetch failed")),
);
check("transport failure помечается неопределённым", telegramDeliveryMayBeUncertain(new Error("fetch failed")));
{
  const rejected = new Error("Telegram sendPhoto failed: Bad Request");
  rejected.telegramHttpStatus = 400;
  check("явный 4xx не считается неопределённой доставкой", !telegramDeliveryMayBeUncertain(rejected));
}

console.log("Успешная доставка и подтверждение:");
{
  const context = freshContext();
  const sends = [];
  const ack = await executeTelegramFileReply({
    params: params({ filePath: fileA, caption: "Обложка для статьи «А»", idempotencyKey: "cover-a-v1" }),
    context,
    validateFile: async (path, threadId) => {
      check("валидатор получает thread активного хода", threadId === "thread-1");
      return path;
    },
    sendFile: async (...args) => {
      sends.push(args);
      return { ok: true, result: { message_id: 501 } };
    },
  });
  check("успех подтверждён message_id", ack.delivered === true && ack.telegramMessageId === 501);
  check("caption отправлен тем же файловым сообщением", sends[0]?.[3] === "Обложка для статьи «А»");
  check("адрес и replyTo нельзя подменить аргументами", sends[0]?.[0] === "chat-1" && sends[0]?.[2] === 41);
  check("canonical path отмечен доставленным", context.deliveredFiles.has(fileA));
  check("использование mid-turn зафиксировано", context.midTurnFileReplyUsed === true);

  const replay = await executeTelegramFileReply({
    params: params({ filePath: fileA, caption: "Обложка для статьи «А»", idempotencyKey: "cover-a-v1" }),
    context,
    validateFile: async (path) => path,
    sendFile: async () => {
      throw new Error("повторная отправка не должна вызываться");
    },
  });
  check("same key/same payload возвращает receipt", replay.replayed === true && replay.telegramMessageId === 501);
  check("same key не отправляет повторно", sends.length === 1);

  await rejects(
    "same key/different payload отклоняется",
    () => executeTelegramFileReply({
      params: params({ filePath: fileA, caption: "Другая подпись", idempotencyKey: "cover-a-v1" }),
      context,
      validateFile: async (path) => path,
      sendFile: async () => ({ result: { message_id: 999 } }),
    }),
    /уже использован/,
  );

  const otherKey = await executeTelegramFileReply({
    params: params({ filePath: fileA, caption: "Обложка для статьи «А»", idempotencyKey: "cover-a-v2" }),
    context,
    validateFile: async (path) => path,
    sendFile: async () => {
      throw new Error("тот же canonical file не должен отправляться повторно");
    },
  });
  check("тот же canonical file подавляется и с другим ключом", otherKey.replayed === true && sends.length === 1);
  await rejects(
    "тот же canonical file с другой подписью не выдаёт ложный ack",
    () => executeTelegramFileReply({
      params: params({ filePath: fileA, caption: "Подпись, которой не было", idempotencyKey: "cover-a-v3" }),
      context,
      validateFile: async (path) => path,
      sendFile: async () => ({ result: { message_id: 777 } }),
    }),
    /с другой подписью/,
  );
}

console.log("Параллельный retry и ошибки доставки:");
{
  const context = freshContext();
  const versionOne = { canonicalPath: fileA, fileName: "article-a.png", sha256: "1".repeat(64) };
  const versionTwo = { canonicalPath: fileA, fileName: "article-a.png", sha256: "2".repeat(64) };
  let currentVersion = versionOne;
  let sends = 0;
  const call = (idempotencyKey) => executeTelegramFileReply({
    params: params({ filePath: fileA, caption: "Та же подпись", idempotencyKey }),
    context,
    validateFile: async () => currentVersion,
    sendFile: async () => ({ result: { message_id: 610 + ++sends } }),
  });
  const first = await call("version-key-1");
  currentVersion = versionTwo;
  await rejects(
    "тот же key с изменившимися байтами даёт collision",
    () => call("version-key-1"),
    /другим файлом, содержимым или подписью/,
  );
  const second = await call("version-key-2");
  check("новый key и новый SHA по прежнему пути отправляют новую версию",
    sends === 2 && first.telegramMessageId !== second.telegramMessageId);

  const final = await deliverPendingFiles({
    requestedPaths: [fileA],
    alreadyDelivered: context.deliveredFiles,
    validateFile: async () => ({
      canonicalPath: fileA,
      fileName: "article-a.png",
      sha256: "3".repeat(64),
    }),
    sendFile: async () => ({ result: { message_id: 699 } }),
    chatId: "chat-1",
    replyTo: 41,
    threadId: "thread-1",
  });
  check("final fallback новой версии не блокируется старым path-only receipt", final.sent === 1);
}

{
  const context = freshContext();
  let sends = 0;
  const call = () => executeTelegramFileReply({
    params: params({ filePath: fileA, caption: "Подпись", idempotencyKey: "parallel-1" }),
    context,
    validateFile: async (path) => path,
    sendFile: async () => {
      sends++;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 5));
      return { result: { message_id: 601 } };
    },
  });
  const [first, second] = await Promise.all([call(), call()]);
  check("параллельные повторы сериализованы", sends === 1);
  check("один вызов новый, второй replay", first.replayed === false && second.replayed === true);
}

{
  const context = freshContext();
  let attempts = 0;
  const action = () => executeTelegramFileReply({
    params: params({ filePath: fileA, caption: "Подпись", idempotencyKey: "retry-after-failure" }),
    context,
    validateFile: async (path) => path,
    sendFile: async () => {
      attempts++;
      if (attempts === 1) throw new Error("Telegram unavailable");
      return { result: { message_id: 602 } };
    },
    deliveryMayBeUncertain: () => false,
  });
  await rejects("ошибка Telegram видна как ошибка", action, /Telegram unavailable/);
  check("ошибка не помечает файл доставленным", context.deliveredFiles.size === 0);
  const retry = await action();
  check("после явной ошибки возможен безопасный retry", retry.telegramMessageId === 602 && attempts === 2);
}

{
  const context = freshContext();
  let releaseFirst;
  let signalStarted;
  const firstStarted = new Promise((resolveStarted) => { signalStarted = resolveStarted; });
  const firstGate = new Promise((resolveFirst) => { releaseFirst = resolveFirst; });
  const first = executeTelegramFileReply({
    params: params({ filePath: fileA, caption: "Первая", idempotencyKey: "queued-first" }),
    context,
    validateFile: async (path) => path,
    sendFile: async () => {
      signalStarted();
      await firstGate;
      return { result: { message_id: 603 } };
    },
  });
  await firstStarted;
  let secondSends = 0;
  const second = executeTelegramFileReply({
    params: params({ filePath: fileB, caption: "Вторая", idempotencyKey: "queued-second" }),
    context,
    validateFile: async (path) => path,
    sendFile: async () => {
      secondSends++;
      return { result: { message_id: 604 } };
    },
  });
  context.suppressDelivery = true;
  const secondCheck = rejects(
    "queued отправка повторно проверяет suppression перед сетью",
    () => second,
    /остановлена/,
  );
  releaseFirst();
  check("уже начатая отправка дренируется при shutdown", (await first).telegramMessageId === 603);
  await secondCheck;
  check("suppressed queued отправка не вызвала Telegram", secondSends === 0);
}

{
  const context = freshContext();
  await rejects(
    "без message_id успех не выдумывается",
    () => executeTelegramFileReply({
      params: params({ filePath: fileA, caption: "Подпись", idempotencyKey: "no-ack" }),
      context,
      validateFile: async (path) => path,
      sendFile: async () => ({ ok: true, result: {} }),
    }),
    /не вернул message_id/,
  );
  check("неподтверждённый файл не записан как delivered", context.deliveredFiles.size === 0);
  await rejects(
    "неподтверждённый ack не пересылается автоматически",
    () => executeTelegramFileReply({
      params: params({ filePath: fileA, caption: "Подпись", idempotencyKey: "no-ack" }),
      context,
      validateFile: async (path) => path,
      sendFile: async () => ({ result: { message_id: 999 } }),
    }),
    /повтор подавлен/,
  );
}

{
  const context = freshContext();
  let sends = 0;
  const action = (key = "ambiguous-1") => executeTelegramFileReply({
    params: params({ filePath: fileA, caption: "Подпись", idempotencyKey: key }),
    context,
    validateFile: async (path) => path,
    sendFile: async () => {
      sends++;
      throw new Error("fetch failed");
    },
  });
  await rejects("неоднозначный transport error возвращает честный blocker", action, /не подтвердил результат/);
  await rejects("same key после ambiguity не шлёт повторно", action, /повтор подавлен/);
  await rejects("другой key для того же файла тоже не обходит защиту", () => action("ambiguous-2"), /неопределённый результат/);
  check("после ambiguity Telegram вызван ровно один раз", sends === 1);
}

console.log("Fail-closed вход:");
{
  const base = { filePath: fileA, caption: "Подпись", idempotencyKey: "safe-key" };
  const noop = { validateFile: async (path) => path, sendFile: async () => ({ result: { message_id: 1 } }) };
  const continuedContext = freshContext();
  let continuedSends = 0;
  const continued = await executeTelegramFileReply({
    params: params(base, { turnId: "parent-or-continuation-turn" }),
    context: continuedContext,
    validateFile: noop.validateFile,
    sendFile: async () => {
      continuedSends++;
      return { result: { message_id: 1 } };
    },
  });
  check(
    "same-thread parent/continuation turn разрешён",
    continued.delivered === true && continuedSends === 1,
  );
  await rejects(
    "без active context доставка отклоняется",
    () => executeTelegramFileReply({ params: params(base), context: null, ...noop }),
    /нет активного Telegram-хода/,
  );
  await rejects(
    "чужой thread отклоняется",
    () => executeTelegramFileReply({ params: params(base, { threadId: "other" }), context: freshContext(), ...noop }),
    /не к активному thread/,
  );
  const suppressed = freshContext();
  suppressed.suppressDelivery = true;
  await rejects(
    "остановленный ход не доставляет",
    () => executeTelegramFileReply({ params: params(base), context: suppressed, ...noop }),
    /остановлена/,
  );
  await rejects(
    "относительный путь запрещён",
    () => executeTelegramFileReply({
      params: params({ ...base, filePath: "cover.png" }), context: freshContext(), ...noop,
    }),
    /абсолютным/,
  );
  await rejects(
    "пустая подпись запрещена",
    () => executeTelegramFileReply({
      params: params({ ...base, caption: "  " }), context: freshContext(), ...noop,
    }),
    /caption обязателен/,
  );
  await rejects(
    "подпись длиннее лимита запрещена",
    () => executeTelegramFileReply({
      params: params({ ...base, caption: "x".repeat(1025) }), context: freshContext(), ...noop,
    }),
    /1024/,
  );
  await rejects(
    "опасный idempotencyKey запрещён",
    () => executeTelegramFileReply({
      params: params({ ...base, idempotencyKey: "../bad key" }), context: freshContext(), ...noop,
    }),
    /недопустимые/,
  );
}

console.log("Финальная доставка не повторяет mid-turn файлы:");
{
  const sent = [];
  const alreadyDelivered = new Set([fileA]);
  const result = await deliverPendingFiles({
    requestedPaths: [fileA, fileA, fileB],
    alreadyDelivered,
    validateFile: async (path) => path,
    sendFile: async (_chatId, path, replyTo) => {
      sent.push({ path, replyTo });
      return { result: { message_id: 700 + sent.length } };
    },
    chatId: "chat-1",
    replyTo: 41,
    threadId: "thread-1",
  });
  check("уже отправленный файл пропущен", result.skipped === 1);
  check(
    "неотправленный файл доставлен один раз",
    result.sent === 1 && sent[0]?.path?.canonicalPath === fileB,
  );
  check("первый новый файл сохраняет replyTo", sent[0]?.replyTo === 41);
}

{
  let sends = 0;
  const result = await deliverPendingFiles({
    requestedPaths: [fileA],
    uncertainDeliveryFiles: new Map([[fileA, { reason: "fetch failed" }]]),
    validateFile: async (path) => path,
    sendFile: async () => {
      sends++;
    },
    chatId: "chat-1",
    replyTo: 41,
    threadId: "thread-1",
  });
  check("final fallback не повторяет ambiguous mid-turn send", sends === 0 && result.uncertain === 1);
  check("неопределённость видна как ошибка доставки", result.errors.length === 1);
}

{
  let sends = 0;
  const uncertainDeliveryFiles = new Map();
  const result = await deliverPendingFiles({
    requestedPaths: ["C:/bridge-outbox/alias-a.png", "C:/bridge-outbox/alias-b.png"],
    uncertainDeliveryFiles,
    validateFile: async () => fileA,
    sendFile: async () => {
      sends++;
      throw new Error("fetch failed");
    },
    chatId: "chat-1",
    replyTo: 41,
    threadId: "thread-1",
  });
  check("два raw-алиаса одного canonical-файла дают только одну попытку", sends === 1);
  check("ambiguous final upload сохраняется как uncertain", result.uncertain === 1 && uncertainDeliveryFiles.has(fileA));
  check("второй canonical-алиас подавлен после первой попытки", result.skipped === 1);
}

console.log("Оригинал картинки документом (asDocument):");
{
  // 06.11.2026: художник слал «оригинал PNG», а он уходил сжатым фото — флага не было.
  const context = freshContext();
  const sends = [];
  const send = async (...args) => { sends.push(args); return { ok: true, result: { message_id: 800 + sends.length } }; };
  await executeTelegramFileReply({
    params: params({ filePath: fileA, caption: "V8 — превью", idempotencyKey: "v8-photo" }),
    context, validateFile: async (path) => path, sendFile: send,
  });
  const doc = await executeTelegramFileReply({
    params: params({ filePath: fileA, caption: "V8 — оригинал", idempotencyKey: "v8-doc", asDocument: true }),
    context, validateFile: async (path) => path, sendFile: send,
  });
  check("тот же файл документом — новая отправка, а не повтор", sends.length === 2 && doc.replayed === false);
  check("флаг доходит до отправки", sends[1]?.[4]?.asDocument === true && !sends[0]?.[4]?.asDocument);
  check("в схеме инструмента есть asDocument", TELEGRAM_FILE_REPLY_TOOL.inputSchema.properties.asDocument?.type === "boolean");
  check("мост шлёт документом при asDocument", /const kind = asDocument \? "document" : fileKindOf\(preparedFile\.fileName\);/.test(bridgeSource));
}

console.log("Ролик кружком (videoNote):");
{
  const context = freshContext();
  const sends = [];
  const send = async (...args) => { sends.push(args); return { ok: true, result: { message_id: 900 + sends.length } }; };
  const note = { bytes: Buffer.from("note"), fileName: "note.mp4", length: 640, duration: 7 };
  const call = (args, prepareVideoNote) => executeTelegramFileReply({
    params: params({ filePath: fileA, caption: "Кружок", ...args }), context, validateFile: async (path) => path, sendFile: send, prepareVideoNote,
  });
  await call({ idempotencyKey: "note-file" });
  const ack = await call({ idempotencyKey: "note-1", videoNote: true }, async () => note);
  check("уходит собранный кружок, без подписи", sends[1]?.[1] === note && sends[1]?.[3] === null && sends[1]?.[4]?.videoNote === note);
  check("тот же файл кружком — новая отправка, а не повтор", sends.length === 2 && ack.delivered && ack.replayed === false);
  let failure = null;
  try { await call({ idempotencyKey: "note-2", videoNote: true }, async () => { throw new Error("ролик длиннее минуты"); }); } catch (error) { failure = error; }
  check("сбой сборки — ошибка до отправки, повтор не подавлен", /длиннее минуты/.test(failure?.message ?? "") && sends.length === 2 && context.uncertainDeliveryFiles.size === 0);
  const again = await call({ idempotencyKey: "note-2", videoNote: true }, async () => note);
  check("после сбоя тот же ключ работает", again.replayed === false && sends.length === 3);
  check("в схеме инструмента есть videoNote", TELEGRAM_FILE_REPLY_TOOL.inputSchema.properties.videoNote?.type === "boolean");
  check("мост шлёт sendVideoNote", /telegramUpload\("sendVideoNote", chatId, "video_note"/.test(bridgeSource) && /prepareVideoNote: videoNoteFromSnapshot/.test(bridgeSource));
}

console.log("");
if (failed) {
  console.log(`ПРОВАЛЕНО проверок: ${failed} из ${failed + passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);
