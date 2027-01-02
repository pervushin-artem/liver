// Вход в веб-панель без окна: делу панели из Telegram (liver-job.mjs) нужны те же её действия, что кнопкам
// страницы. Отдельного пути в сервер для этого нет: вход — той же подписанной одноразовой ссылкой, что у
// программы Liver (auth.mjs), запросы — те же /api/* с cookie, токеном страницы и Origin.

import { request as httpRequest } from "node:http";

import { openPanel } from "./open-panel.mjs";

const SERVER_WAIT_MS = 30_000;

/** Войти; сервер не запущен — поднять его (службу — нет). → запрос (method, path, body, { timeoutMs }) → ответ JSON. */
export async function openPanelSession({ env = process.env } = {}) {
  const url = new URL(await openPanel({ env, supervise: false, openUrl: () => {}, waitMs: SERVER_WAIT_MS }));
  const entered = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(SERVER_WAIT_MS) });
  const cookie = entered.headers.get("set-cookie")?.split(";")[0];
  const csrf = /#k=(.+)$/.exec(entered.headers.get("location") ?? "")?.[1];
  if (!cookie || !csrf) throw new Error(`web panel sign-in: HTTP ${entered.status}`);

  // Не fetch: обновление отвечает, когда уже стоит, а fetch ждёт начала ответа не дольше пяти минут.
  return (method, path, body, { timeoutMs = 60_000 } = {}) => new Promise((done, fail) => {
    const headers = { Cookie: cookie, "X-CSRF-Token": csrf, Origin: url.origin, "Content-Type": "application/json" };
    const req = httpRequest(new URL(path, url), { method, headers, signal: AbortSignal.timeout(timeoutMs) }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (part) => { text += part; }).on("error", fail).on("end", () => {
        let answer = null;
        try { answer = JSON.parse(text); } catch { /* не JSON: скажет код ответа */ }
        if (res.statusCode === 200 && answer) done(answer);
        else fail(new Error(answer?.error || `HTTP ${res.statusCode}`));
      });
    });
    req.on("error", fail);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
