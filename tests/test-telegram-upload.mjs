// Multipart и запасной путь настоящих функций отправки моста (sendFile, sendAlbum из
// telegram-outbound.mjs) с настоящим клиентом Bot API моста (telegram-client.mjs); fetch
// подменяется здесь же, в Telegram ничего не уходит.
import { mkdtempSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Замер ролика — без ffprobe: здесь проверяется, каким методом файл уходит. Подмена — только
// для telegram-outbound.mjs; остальное из video-meta.mjs (sendVideoChecked) — настоящее.
const videoMetaUrl = new URL("../claude-router/video-meta.mjs", import.meta.url).href;
const fakeVideoMeta = `export * from ${JSON.stringify(videoMetaUrl)};
export const videoMeta = async () => ({ meta: { width: 640, height: 360, duration: 3 }, thumb: null });`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/\/codex-bridge\/telegram-outbound\.mjs$/.test(context.parentURL ?? "") && specifier === "../claude-router/video-meta.mjs") {
      return { url: `data:text/javascript,${encodeURIComponent(fakeVideoMeta)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { createTelegramOutbound } = await import("../codex-bridge/telegram-outbound.mjs");
const { telegramDeliveryMayBeUncertain } = await import("../codex-bridge/telegram-file-reply-common.mjs");
const { createBridgeTelegramApi } = await import("../codex-bridge/telegram-client.mjs");

// Куда писать можно — список доступа (assertOutbound моста, общий для всего исходящего).
let allowedChats = new Set(["chat-1"]);
const upload = {
  ...createTelegramOutbound({
    accessGate: { chatAllowed: (id) => allowedChats.has(id) },
    chatLog: { called() {} },
    runtime: {},
    // Клиент Bot API моста; fetch тест подменяет на ходу.
    tg: createBridgeTelegramApi("1:test", { base: "https://telegram.invalid" }),
  }),
  setAllowedChats(ids) { allowedChats = new Set(ids); },
};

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
  // Картинка (cover.png) уходит sendPhoto: поле «photo» в multipart.
  console.log("Multipart одного файлового сообщения:");
  const seen = [];
  globalThis.fetch = async (url, options) => {
    seen.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 801 } }) };
  };
  const ack = await upload.sendFile("chat-1", preparedFile, 42, "Русская подпись");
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
  await upload.sendFile("chat-1", preparedFile, 42, "После подмены пути");
  check(
    "подмена файла на диске после snapshot не меняет upload",
    Buffer.from(await seen[0]?.options?.body?.get("photo")?.arrayBuffer()).equals(fileBytes),
  );

  seen.length = 0;
  await upload.sendFile("chat-1", preparedFile, "schedule-cron-1", "Подпись");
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
  for (const [name, answer] of [
    ["обрыв", () => { throw new TypeError("fetch failed"); }],
    ["502", () => ({ ok: false, status: 502, json: async () => ({ ok: false, error_code: 502, description: "Bad Gateway" }) })],
  ]) {
    seen.length = 0;
    globalThis.fetch = async (url, options) => { seen.push({ url, options }); return answer(); };
    await rejects(`видео, ${name} — ошибка, а не документ следом`, () => upload.sendFile("chat-1", { fileName: "a.mp4", bytes: Buffer.from("v") }, 42), /fetch failed|Bad Gateway/);
    check(`видео, ${name} — одна отправка`, seen.length === 1 && /sendVideo$/.test(seen[0].url));
  }

  for (const status of [429, 403]) {
    for (const name of ["a.mp4", "b.png", "c.gif"]) {
      seen.length = 0;
      globalThis.fetch = async (url, options) => { seen.push({ url, options }); return { ok: false, status, json: async () => ({ ok: false, error_code: status, description: `HTTP ${status}` }) }; };
      await rejects(`${name}, ${status} — ошибка`, () => upload.sendFile("chat-1", { fileName: name, bytes: Buffer.from("v") }, 42), new RegExp(`HTTP ${status}`));
      check(`${name}, ${status} — документом не уходит`, seen.length === 1);
    }
  }
  // Ролик принят без размеров и не удалился, а повторный отклонён: в чате что-то есть.
  seen.length = 0;
  globalThis.fetch = async (url, options) => {
    seen.push({ url, options });
    if (seen.length === 1) return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 77, video: { duration: 0 } } }) };
    return { ok: false, status: 400, json: async () => ({ ok: false, error_code: 400, description: "Bad Request" }) };
  };
  const left = await upload.sendFile("chat-1", { fileName: "a.mp4", bytes: Buffer.from("v") }, 42).catch((error) => error);
  check("оставшийся ролик: номер в ошибке", left instanceof Error && left.message.includes("77"), String(left?.message));
  check("оставшийся ролик: квитанция — «неизвестно», повтора нет", telegramDeliveryMayBeUncertain(left) === true);
  check("оставшийся ролик: документом не уходит", seen.map((x) => x.url.split("/").pop()).join() === "sendVideo,deleteMessage,sendVideo", seen.map((x) => x.url).join());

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
  removeTestDir(root);
}

console.log("");
if (failed) {
  console.log(`ПРОВАЛЕНО проверок: ${failed} из ${failed + passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);
