// Multipart and fallback behavior of the bridge's real upload functions, with
// fetch mocked locally so nothing is sent to Telegram.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const bridgePath = join(here, "..", "codex-bridge", "bridge.mjs");
const helpersUrl = pathToFileURL(join(here, "..", "codex-bridge", "telegram-file-reply.mjs")).href;
const clientUrl = pathToFileURL(join(here, "..", "console-core", "telegram-api.mjs")).href;
const actionsUrl = pathToFileURL(join(here, "..", "console-core", "telegram-chat-actions.mjs")).href;
const clientOfBridgeUrl = pathToFileURL(join(here, "..", "codex-bridge", "telegram-client.mjs")).href;
const videoMetaUrl = pathToFileURL(join(here, "..", "claude-router", "video-meta.mjs")).href;
const source = await readFile(bridgePath, "utf8");

function cut(from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`block not found: ${from}`);
  return source.slice(start, end);
}

const moduleText = `
import { shouldRetryPhotoAsDocument, telegramReplyMessageId } from ${JSON.stringify(helpersUrl)};
import { NO_TIMEOUTS, createTelegramApi } from ${JSON.stringify(clientUrl)};
import { fileKindOf } from ${JSON.stringify(actionsUrl)};
import { sendVideoChecked } from ${JSON.stringify(videoMetaUrl)};
// Замер ролика — без ffprobe: здесь проверяется, каким методом файл уходит.
const videoMeta = async () => ({ meta: { width: 640, height: 360, duration: 3 }, thumb: null });
function telegram() { throw new Error("в этой проверке мост не зовёт JSON-методы"); }
import { mimeTypeFor } from ${JSON.stringify(clientOfBridgeUrl)};
const chatLog = { called() {} };
// Клиент Bot API — общий (console-core/telegram-api.mjs), как у моста; fetch тест подменяет на ходу.
const tg = createTelegramApi("1:test", { base: "https://telegram.invalid", timeouts: NO_TIMEOUTS, mimeTypeFor });
function formatError(error) { return error instanceof Error ? error.message : String(error); }
// Куда писать можно — список доступа (assertOutbound моста, вырезан вместе с отправкой).
let allowedChats = new Set(["chat-1"]);
const accessGate = { chatAllowed: (id) => allowedChats.has(id) };
export function setAllowedChats(ids) { allowedChats = new Set(ids); }
${cut("async function sendFile", "async function downloadTelegramFile")}
${cut("function assertOutbound", "async function sendText")}
export { sendAlbum, sendFile, telegramUpload };
`;
const upload = await import(`data:text/javascript,${encodeURIComponent(moduleText)}`);

let failed = 0;
let passed = 0;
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

const root = mkdtempSync(join(tmpdir(), "codex-telegram-upload-"));
const file = join(root, "cover.png");
const fileBytes = Buffer.from("fake png bytes");
writeFileSync(file, fileBytes);
const preparedFile = { fileName: "cover.png", bytes: fileBytes };
const originalFetch = globalThis.fetch;

try {
  console.log("Multipart одного файлового сообщения:");
  const seen = [];
  globalThis.fetch = async (url, options) => {
    seen.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 801 } }) };
  };
  const ack = await upload.telegramUpload("sendPhoto", "chat-1", "photo", preparedFile, 42, "Русская подпись");
  const form = seen[0]?.options?.body;
  check("получен Telegram ack", ack?.result?.message_id === 801);
  check("подпись находится в том же multipart", form?.get("caption") === "Русская подпись");
  check("файл находится в том же multipart", form?.get("photo") instanceof Blob);
  check(
    "multipart содержит именно байты immutable snapshot",
    Buffer.from(await form?.get("photo")?.arrayBuffer()).equals(fileBytes),
  );
  check("числовой reply_parameters добавлен", JSON.parse(form?.get("reply_parameters"))?.message_id === 42);
  check("поля multipart — в прежнем порядке моста", JSON.stringify([...(form?.keys() ?? [])]) === JSON.stringify(["chat_id", "reply_parameters", "caption", "photo"]), JSON.stringify([...(form?.keys() ?? [])]));
  check("часть файла — с типом по расширению", form?.get("photo")?.type === "image/png");

  writeFileSync(file, Buffer.from("replacement bytes at original path"));
  seen.length = 0;
  await upload.telegramUpload("sendPhoto", "chat-1", "photo", preparedFile, 42, "После подмены пути");
  check(
    "подмена файла на диске после snapshot не меняет upload",
    Buffer.from(await seen[0]?.options?.body?.get("photo")?.arrayBuffer()).equals(fileBytes),
  );

  seen.length = 0;
  await upload.telegramUpload("sendPhoto", "chat-1", "photo", preparedFile, "schedule-cron-1", "Подпись");
  check("synthetic id планировщика не попадает в Telegram", seen[0]?.options?.body?.get("reply_parameters") === null);

  console.log("Безопасный photo → document fallback:");
  seen.length = 0;
  globalThis.fetch = async (url, options) => {
    seen.push({ url, options });
    if (seen.length === 1) {
      return {
        ok: false,
        status: 400,
        json: async () => ({ ok: false, description: "Bad Request: PHOTO_INVALID_DIMENSIONS" }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 802 } }) };
  };
  const fallback = await upload.sendFile("chat-1", preparedFile, 42, "Та же подпись");
  check("явный 4xx даёт один document fallback", seen.length === 2 && /sendPhoto$/.test(seen[0].url) && /sendDocument$/.test(seen[1].url));
  check("fallback получил ту же подпись", seen[1]?.options?.body?.get("caption") === "Та же подпись");
  check("fallback возвращает подтверждение document", fallback?.result?.message_id === 802);

  seen.length = 0;
  globalThis.fetch = async (url, options) => {
    seen.push({ url, options });
    throw new TypeError("fetch failed");
  };
  await rejects(
    "неоднозначный network failure возвращается без document retry",
    () => upload.sendFile("chat-1", preparedFile, 42, "Подпись"),
    /fetch failed/,
  );
  check("после network failure был ровно один HTTP-вызов", seen.length === 1);

  console.log("Каким методом уходит файл (общий fileKindOf, console-core/telegram-chat-actions.mjs):");
  globalThis.fetch = async (url, options) => {
    seen.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 803 } }) };
  };
  for (const [name, method, field] of [["a.gif", "sendAnimation", "animation"], ["b.png", "sendPhoto", "photo"], ["c.JPG", "sendPhoto", "photo"], ["d.webp", "sendPhoto", "photo"], ["e.mp4", "sendVideo", "video"], ["f.txt", "sendDocument", "document"]]) {
    seen.length = 0;
    await upload.sendFile("chat-1", { fileName: name, bytes: Buffer.from(name) }, 42, "Подпись");
    check(`${name} — ${method}`, seen.length === 1 && seen[0].url.endsWith(`/${method}`) && seen[0].options.body.get(field) instanceof Blob, seen.map((x) => x.url).join(", "));
    check(`${name} — подпись при файле`, seen[0]?.options?.body?.get("caption") === "Подпись");
  }
  for (const name of ["a.gif", "b.png", "e.mp4"]) {
    seen.length = 0;
    await upload.sendFile("chat-1", { fileName: name, bytes: Buffer.from(name) }, 42, null, { asDocument: true });
    check(`${name} с asDocument — документом`, seen.length === 1 && seen[0].url.endsWith("/sendDocument"));
  }
  seen.length = 0;
  globalThis.fetch = async (url, options) => {
    seen.push({ url, options });
    if (seen.length === 1) return { ok: false, status: 400, json: async () => ({ ok: false, description: "Bad Request: wrong file" }) };
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 804 } }) };
  };
  await upload.sendFile("chat-1", { fileName: "a.gif", bytes: Buffer.from("gif") }, 42, "GIF");
  check("анимация отклонена явно — один повтор документом с подписью", seen.length === 2 && /sendAnimation$/.test(seen[0].url) && /sendDocument$/.test(seen[1].url) && seen[1].options.body.get("caption") === "GIF");

  console.log("Альбом (sendMediaGroup):");
  seen.length = 0;
  globalThis.fetch = async (url, options) => {
    seen.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: [{ message_id: 901 }, { message_id: 902 }] }) };
  };
  const second = { fileName: "second.jpg", bytes: Buffer.from("second") };
  const album = await upload.sendAlbum("chat-1", [preparedFile, second], 42, "Серия");
  const albumForm = seen[0]?.options?.body;
  const media = JSON.parse(albumForm?.get("media") ?? "[]");
  check("один вызов sendMediaGroup", seen.length === 1 && /sendMediaGroup$/.test(seen[0].url));
  check("обе картинки как фото по attach-ссылкам", media.length === 2 && media.every((m, i) => m.type === "photo" && m.media === `attach://p${i}`));
  check("подпись только у первой", media[0].caption === "Серия" && media[1].caption === undefined);
  check("байты частей — снимки файлов", Buffer.from(await albumForm.get("p1").arrayBuffer()).equals(second.bytes));
  check("ответ на сообщение передан", JSON.parse(albumForm.get("reply_parameters")).message_id === 42);
  check("возвращены id всех фото", album.result.length === 2);
  globalThis.fetch = async () => ({ ok: false, status: 400, json: async () => ({ ok: false, description: "Bad Request: wrong file" }) });
  try { await upload.sendAlbum("chat-1", [preparedFile, second]); check("отказ альбома — ошибка", false); }
  catch (error) { check("отказ альбома несёт HTTP-статус для решения о фолбэке", error.telegramHttpStatus === 400 && /sendMediaGroup failed/.test(error.message)); }

  console.log("Чат не в списке доступа (группу убрали посреди хода):");
  seen.length = 0;
  globalThis.fetch = async (url, options) => { seen.push({ url, options }); return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) }; };
  upload.setAllowedChats([]);
  for (const [name, send] of [["файл", () => upload.sendFile("-100", preparedFile, 42)], ["альбом", () => upload.sendAlbum("-100", [preparedFile, second])]]) {
    try { await send(); check(`${name}: отказ`, false); }
    catch (error) { check(`${name}: отказ до отправки (EACCES — не «доставка неизвестна»)`, error.code === "EACCES" && /не допущен/.test(error.message), String(error?.message)); }
  }
  check("в Telegram ничего не ушло", seen.length === 0);
} finally {
  globalThis.fetch = originalFetch;
  rmSync(root, { recursive: true, force: true });
}

console.log("");
if (failed) {
  console.log(`ПРОВАЛЕНО проверок: ${failed} из ${failed + passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);
