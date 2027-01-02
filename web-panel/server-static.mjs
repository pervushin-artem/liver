// Файлы интерфейса со строгой CSP и страница «нужен вход» веб-панели.

import { extname } from "node:path";

import { FALLBACK, availableLanguages, readLanguage, readNewWindow, translator } from "../console-core/i18n.mjs";
import { formatVersion } from "../console-core/update.mjs";
import { systemKind } from "../console-core/platform/system.mjs";
import { ASSET_RE, RUNNING_VERSION } from "./build-stamp.mjs";
import { TYPES, securityHeaders, send, token } from "./server-http.mjs";
import { readWindowView } from "./window-view.mjs";

// Страница «нужен вход» (HTML на языке панели): без сессии, после использованной ссылки, в
// браузере без токена страницы. Человеку — как открыть Liver заново на его системе; команды
// консоли — под свёрнутым «Для разработчика». Своя строгая CSP: ни скриптов, ни запросов, стиль —
// только встроенный с одноразовым nonce. Все тексты — из словаря, и всё равно экранируются.
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const SIGNIN_STYLE = "body{margin:0;font:15px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif;background:#f6f6f3;color:#141518}"
  + "main{max-width:520px;margin:12vh auto 0;padding:28px 24px;background:#fff;border:1px solid #e2e2dc;border-radius:12px;box-sizing:border-box}"
  + "@media (max-width:600px){main{margin:0;border:0;border-radius:0;min-height:100vh}}"
  + ".mark{font-weight:700;letter-spacing:.32em;font-size:13px}.mark i{color:#d9480f;font-style:normal}"
  + "h1{font-size:22px;margin:18px 0 8px}p{margin:8px 0}.reason{color:#8a2c0d}"
  + "details{margin-top:20px;color:#5c5d63;font-size:13px}summary{cursor:pointer}"
  + "code{display:block;margin-top:6px;padding:8px 10px;background:#f1f1ec;border-radius:6px;font:12.5px ui-monospace,Consolas,monospace;overflow-wrap:anywhere}";

/** Фраза «панель не ответила» на каждом языке словаря — странице, которая сам словарь не получила (app.js). */
const startFailed = () => availableLanguages().map(({ id }) => { const tr = translator(id); return `<p lang="${escapeHtml(id)}">${escapeHtml(tr("common.start_failed"))}</p>`; }).join("");

/** То же для строки «загрузилась не вся» (#page-lost): фразу на языке панели потом поставит словарь. */
const everyLanguage = (key) => availableLanguages().map(({ id }) => `<span lang="${escapeHtml(id)}">${escapeHtml(translator(id)(key))}</span>`).join(" · ");

/** assets — файлы страницы той же версии, что сервер (build-stamp.mjs readAssets). */
export function createStatic({ env, tr, assets }) {
  function sendSignin(res, status, reasonKey = null) {
    const saved = readLanguage(env);
    const lang = availableLanguages().some((l) => l.id === saved) ? saved : FALLBACK;
    const nonce = token(16);
    const where = { windows: "server.signin.text_win", macos: "server.signin.text_mac" }[systemKind()] ?? "server.signin.text_linux";
    const command = "node web-panel/open.mjs --browser";
    const html = `<!DOCTYPE html><html lang="${escapeHtml(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`
      + `<title>${escapeHtml(tr("server.signin.title"))} · Liver</title><style nonce="${nonce}">${SIGNIN_STYLE}</style></head><body><main>`
      + `<div class="mark">LIVER<i>_</i></div><h1>${escapeHtml(tr("server.signin.title"))}</h1>`
      + (reasonKey ? `<p class="reason">${escapeHtml(tr(reasonKey))}</p>` : "")
      + `<p>${escapeHtml(tr(where))}</p><p>${escapeHtml(tr("server.signin.tray"))}</p>`
      + `<details><summary>${escapeHtml(tr("server.signin.developers"))}</summary><p>${escapeHtml(tr("server.signin.browser"))}</p><code>${escapeHtml(command)}</code></details>`
      + "</main></body></html>";
    res.writeHead(status, {
      "Content-Type": TYPES[".html"], "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY",
      "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    });
    res.end(html);
  }

  /** Статика интерфейса — вошедшему (сессию проверяет обработчик запросов). */
  function serveStatic(res, url) {
    const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const body = ASSET_RE.test(name) ? assets.get(name) : undefined;
    if (!body) return send(res, 404, "not found", securityHeaders);
    if (name === "index.html") {
      // Терминал (xterm.js) рисует экран своими элементами <style>, а style-src 'self' их
      // запрещает. Не 'unsafe-inline', а одноразовый nonce на страницу: стили с ним ставит
      // только код страницы (terminals.js), внедрённая разметка его не знает. Скрипты — как были.
      const nonce = token(16);
      // Заголовок окна — с версией этого сервера, как у других программ: «Liver 1.3001».
      // Номер — с которым запущен этот сервер (build-stamp.mjs): после обновления новый сервер отдаёт новый.
      const page = body.toString("utf8").replace('<meta name="style-nonce" content="">', `<meta name="style-nonce" content="${nonce}">`)
        .replace("<title>Liver</title>", `<title>Liver ${formatVersion(RUNNING_VERSION)}</title>`)
        .replace('<template id="start-failed"></template>', () => `<template id="start-failed">${startFailed()}</template>`)
        .replace(/(data-i18n="(common\.page_(?:lost|reload))">)(?=<)/g, (_all, tag, key) => `${tag}${everyLanguage(key)}`)
        .replace('<template id="window-view"></template>', () => `<template id="window-view">${escapeHtml(JSON.stringify({ view: readWindowView(env), keep: readNewWindow(env) }))}</template>`);
      const csp = securityHeaders["Content-Security-Policy"].replace("style-src 'self'", `style-src 'self' 'nonce-${nonce}'`);
      res.writeHead(200, { "Content-Type": TYPES[".html"], "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...securityHeaders, "Content-Security-Policy": csp });
      return res.end(page);
    }
    res.writeHead(200, { "Content-Type": TYPES[extname(name)], "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...securityHeaders });
    return res.end(body);
  }

  return { sendSignin, serveStatic };
}
