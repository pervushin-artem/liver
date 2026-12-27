// Предзагрузка для тестов моста Codex целиком (node --import <этот файл> bridge.mjs): запросы
// к api.telegram.org уходят в поддельный Bot API (tests/fixtures/fake-bot-api.mjs) по адресу
// FAKE_TELEGRAM_URL. У самого моста адрес Telegram зашит: подменить его переменной окружения
// значило бы дать способ увести токен бота на чужой сервер.
const target = process.env.FAKE_TELEGRAM_URL;
if (!target) throw new Error("FAKE_TELEGRAM_URL не задан");
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (typeof url === "string" && url.startsWith("https://api.telegram.org/")) return realFetch(target + url.slice("https://api.telegram.org".length), init);
  return realFetch(input, init);
};
