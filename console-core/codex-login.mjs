// Отказ входа Codex (ChatGPT) по тексту ошибки — один разбор на мост (codex-bridge/owner-errors.mjs,
// app-server-client.mjs) и ленту «Что происходит» (activity-feed.mjs).
//
// app-server читает вход при запуске и держит его в памяти. При отказе сервера он перечитывает вход с диска
// сам, но только того же аккаунта; другой аккаунт (или выход) — отказ до перезапуска app-server
// (исходники Codex 0.180, login/src/auth/manager.rs: UnauthorizedRecovery, reload_if_account_id_matches;
// запроса «перечитать вход» в протоколе нет).
const OTHER_ACCOUNT = /signed in to another account/i;
const EXPIRED = [/refresh token was revoked/i, /could not be refreshed/i, /sign in again/i, /invalid_jwt/i];

/** "restart" — на компьютере сменили аккаунт, чинит перезапуск агента; "login" — нужен новый вход; null — не о входе. */
export function codexLoginRefusal(text) {
  const message = String(text ?? "");
  if (OTHER_ACCOUNT.test(message)) return "restart";
  return EXPIRED.some((pattern) => pattern.test(message)) ? "login" : null;
}
