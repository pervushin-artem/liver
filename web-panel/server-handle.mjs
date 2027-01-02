// Обработчик запросов веб-панели: порядок проверок одного запроса. Host, вход по ссылке и
// здоровье — до сессии; /api/* — cookie, токен вкладки и Origin, затем поток консоли и таблица
// маршрутов (модули server-*.mjs); прочее — статика интерфейса, только вошедшему.

import { messageOf, panelTranslator } from "../console-core/i18n.mjs";
import { HttpError, handlerFailure } from "./server-errors.mjs";
import { readBody, send } from "./server-http.mjs";

/** routes — [метод, регулярное выражение пути, обработчик(body, params, session, url, request)], по порядку. */
export function createHandler({ env, tr, failed, routes, sessions, staticFiles, terminals }) {
  const { sessionOf, tabSessionOf, origin, hostAllowed } = sessions;
  const { sendSignin, serveStatic } = staticFiles;

  return async function handle(req, res) {
    try {
      if (!hostAllowed(req)) return send(res, 421, "bad Host");
      const url = new URL(req.url, origin());

      // Выдача одноразового кода — только по секрету из профиля пользователя.
      if (url.pathname === "/api/launch-code" && req.method === "POST") return sessions.launchCode(req, res);
      if (url.pathname === "/api/health") return sessions.health(res, url);
      if (url.pathname === "/login" && req.method === "GET") return await sessions.login(req, res, url);
      if (url.pathname === "/login" && req.method === "POST") return await sessions.renew(req, res);

      // Страница входа сама по себе: на неё уходит вкладка браузера без токена страницы (app.js, app-api.js).
      if (url.pathname === "/signin" && req.method === "GET") return sendSignin(res, 200);

      const cookieSession = sessionOf(req);
      if (url.pathname.startsWith("/api/")) {
        if (!cookieSession) return send(res, 401, { error: tr("server.login_again") });
        const session = tabSessionOf(req, cookieSession);
        if (!session) return send(res, 403, { error: tr("server.tab_without_login") });
        if (req.method !== "GET" && req.headers.origin !== origin()) return send(res, 403, { error: "foreign Origin" });
        // Поток консоли — не JSON-ответ, а строки JSON, пока окно смотрит.
        const streamMatch = req.method === "GET" && /^\/api\/terminals\/([a-z0-9-]+)\/stream$/.exec(url.pathname);
        if (streamMatch) {
          let opened;
          try { opened = await terminals.stream(streamMatch[1], res); } catch (error) {
            if (error?.code === "EBUSYTERM") return send(res, 429, { error: tr("server.terminal_busy") });
            // Держатель консолей не ответил — 502; ошибка кода — та же строка человеку, но в журнал.
            if (handlerFailure(error) === "bug") failed(`GET ${url.pathname}`, String(error?.stack ?? error));
            return send(res, 502, { error: tr("server.terminal_unreachable") });
          }
          if (!opened) return send(res, 404, { error: tr("server.terminal_gone") });
          return;
        }
        for (const [method, pattern, handler] of routes) {
          if (method !== req.method) continue;
          const match = pattern.exec(url.pathname);
          if (!match) continue;
          let params;
          try { params = match.slice(1).map(decodeURIComponent); } catch { return send(res, 404, { error: tr("server.no_method") }); }
          // Запрос, который ждёт (server-live.mjs): действует ли ещё вход и не ушло ли окно.
          const request = { allowed: () => Boolean(tabSessionOf(req, sessionOf(req))), onClose: (fn) => { if (res.destroyed) fn(); else res.once("close", fn); } };
          const body = method === "GET" || method === "DELETE" ? {} : await readBody(req, tr);
          try {
            return send(res, 200, await handler(body, params, session, url, request));
          } catch (error) {
            if (error instanceof HttpError) throw error;
            const t = panelTranslator(env);
            // Отказ ядра (TextError с ключом словаря или Error с причиной) — ответ на ввод: 400.
            const kind = handlerFailure(error);
            if (kind === "refusal") return send(res, 400, { error: messageOf(error, t) });
            // Ошибка кода или системы (диск, процесс) — не ввод человека: 500 и строка в журнале
            // со стеком (секреты замаскированы); человеку ошибка кода — общими словами, системы — с причиной.
            failed(`${req.method} ${url.pathname}`, String(error?.stack ?? error));
            return send(res, 500, { error: kind === "bug" ? t("server.internal") : messageOf(error, t) });
          }
        }
        return send(res, 404, { error: tr("server.no_method") });
      }

      // Статика интерфейса. Без сессии — только страница-заглушка о входе.
      if (req.method !== "GET") return send(res, 405, "method not allowed");
      if (!cookieSession) return sendSignin(res, 401);
      return serveStatic(res, url);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) failed(`${req.method} ${String(req.url ?? "").split("?")[0]}`, String(error?.stack ?? error));
      return send(res, status, { error: status === 500 ? tr("server.internal") : messageOf(error, panelTranslator(env)), ...(error?.extra ?? {}) }, status === 413 ? { Connection: "close" } : {});
    }
  };
}
