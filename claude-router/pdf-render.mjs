// HTML → PDF без команд у агента.
//
// Сессии чатов, кроме лички владельца, работают без команд и кода (--restricted): иначе
// любой участник группы управлял бы компьютером владельца через агента. Живая проверка
// 02.11.2026: попросили в группе PDF — агент ответил «создание файлов мне закрыто».
// Поэтому PDF собирает роутер: агент пишет HTML в папку чата, роутер печатает его
// установленным браузером (Edge или Chrome) в безголовом режиме.
//
// Граница безопасности. HTML пишет агент по просьбе собеседника, а браузер видит весь
// диск: страница, открытая с file://, могла бы вставить в PDF чужой файл через <iframe>
// или <img>. Поэтому страница отдаётся с одноразового http://127.0.0.1 и с заголовком
// CSP: страница с http-адреса не может ни загрузить file://, ни перейти на него, а CSP
// закрывает скрипты и любые внешние загрузки — картинки и шрифты только встроенные (data:).
//
// Переход на другой адрес CSP не закрывает: <meta http-equiv="refresh"> отправлял браузер
// владельца по любому адресу, в том числе в домашнюю сеть (исполнением, 01.12.2026).
// Поэтому защит две, и каждая проверена отдельно (tests/test-media-safety.mjs):
// 1. этот же временный сервер — прокси браузера для ВСЕХ адресов, включая localhost: он
//    отдаёт только страницу отчёта, остальному отказывает и никуда не ходит;
// 2. sandbox в CSP не даёт странице перейти самой, и печатается отчёт, а не отказ прокси.

import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { browserCandidates, desktopAppEnv } from "../console-core/platform/programs.mjs";
import { electronBinary } from "../console-core/platform/desktop.mjs";
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке

export const PDF_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline' data:; img-src data:; font-src data:; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
const TIMEOUT_MS = 60_000;
/** Сколько знаков о сбое печати — журналу: конец, там причина. */
const DETAILS_MAX = 4000;

export function findBrowser(explicit) {
  if (explicit) return existsSync(explicit) ? explicit : null;
  return browserCandidates().find((p) => existsSync(p)) ?? null;
}

const here = dirname(fileURLToPath(import.meta.url));
const ELECTRON_SCRIPT = join(here, "pdf-electron.mjs");

/** Electron программы Liver — запасной принтер PDF (тот же Chromium внутри). */
export function electronPrinter({ desktop = join(here, "..", "desktop"), platform = process.platform, exists = existsSync } = {}) {
  const exe = electronBinary(desktop, platform);
  return exists(exe) ? exe : null;
}

/** Чем печатать: браузер, а без него — Electron программы Liver. null — нечем. */
export function findPdfPrinter({ browser, electron = electronPrinter } = {}) {
  const exe = findBrowser(browser);
  if (exe) return { kind: "browser", exe };
  if (browser) return null;
  const app = electron();
  return app ? { kind: "electron", exe: app } : null;
}

/**
 * Прокси, который знает ровно одну страницу. Её адрес вымышленный (.invalid не существует
 * ни в одной сети): мимо прокси браузер её не откроет. Возвращает { url, port, served, close }.
 */
function servePage(html, csp) {
  const url = `http://pdf.invalid/${randomBytes(16).toString("hex")}.html`;
  let served = false;
  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== url) { res.writeHead(403, { Connection: "close" }); return res.end(); }
    served = true;
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", Connection: "close",
      ...(csp ? { "Content-Security-Policy": csp } : {}),
    });
    res.end(html);
  });
  // https и прочие туннели; смены протокола тоже нет.
  for (const event of ["connect", "upgrade"]) server.on(event, (_req, socket) => { socket.on("error", () => {}); socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); });
  server.on("clientError", (_error, socket) => socket.destroy());
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({
      url,
      port: server.address().port,
      served: () => served,
      close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }),
    }));
  });
}

/**
 * Почему программа печати не дала PDF: чем кончилась (код выхода, сигнал, срок) и дошла ли до страницы.
 * message видит агент, в том числе в чате гостя: слов самой программы там нет — в них бывают пути
 * компьютера с именем пользователя. Они — в details, для журнала (его пишет тот, кто печатал).
 */
export function printFailure(error, stderr, { served }) {
  const how = error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "вывел слишком много текста и снят"
    : error.killed ? `не уложился в ${TIMEOUT_MS / 1000} с и снят`
      : error.signal ? `завершён сигналом ${error.signal}`
        : typeof error.code === "number" ? `вышел с кодом ${error.code}${error.code > 255 ? ` (0x${error.code.toString(16)})` : ""}` : `не запустился${error.code ? `: ${error.code}` : ""}`;
  const message = `браузер не напечатал PDF: ${how}; страницу отчёта ${served ? "открыл" : "не открыл"}`;
  const said = String(stderr ?? "").trim();   // execFile уже дописывает его к «Command failed: …»
  return Object.assign(new Error(message), { details: (error.message.includes(said) ? error.message : `${error.message}\n${said}`).trim().slice(-DETAILS_MAX) });
}

/**
 * Печатает HTML в PDF. Бросает ошибку с понятной причиной — её увидит агент.
 * @param {Buffer|string} html
 * @param {string} outPdf
 */
/* csp — только для проверки: прокси обязан держать и без него. */
export async function renderPdf(html, outPdf, { browser, csp = PDF_CSP, printer = findPdfPrinter({ browser }) } = {}) {
  if (!printer) throw new Error("на компьютере нет Edge, Chrome или Chromium, а программа Liver без окна (Electron) — PDF собрать нечем");
  const { exe: program } = printer;
  const profile = mkdtempSync(join(tmpdir(), "chat-pdf-"));
  const srv = await servePage(html, csp);
  try {
    if (existsSync(outPdf)) rmSync(outPdf);
    await new Promise((resolve, reject) => {
      const done = (err, _stdout, stderr) => (err && !existsSync(outPdf) ? reject(printFailure(err, stderr, { served: srv.served() })) : resolve());
      if (printer.kind === "electron") {
        const env = { ...desktopAppEnv(process.env), LIVER_PDF_URL: srv.url, LIVER_PDF_PROXY: `http://127.0.0.1:${srv.port}`, LIVER_PDF_OUT: outPdf, LIVER_PDF_PROFILE: profile };
        return execFile(program, [ELECTRON_SCRIPT], { windowsHide: true, timeout: TIMEOUT_MS, env }, done);
      }
      execFile(program, [
        "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
        "--disable-extensions", "--disable-sync", "--no-pdf-header-footer", "--disable-background-networking",
        // <-loopback> снимает встроенное исключение: без него localhost шёл бы мимо прокси.
        `--proxy-server=http://127.0.0.1:${srv.port}`, "--proxy-bypass-list=<-loopback>",
        `--user-data-dir=${profile}`, `--print-to-pdf=${outPdf}`, srv.url,
      ], { windowsHide: true, timeout: TIMEOUT_MS }, done);
    });
    // Настройки компьютера могут навязать другой прокси — тогда в PDF не наша страница.
    if (!srv.served()) {
      rmSync(outPdf, { force: true });
      throw new Error("браузер не открыл страницу отчёта (возможно, настройки компьютера задают свой прокси)");
    }
    if (!existsSync(outPdf) || statSync(outPdf).size === 0) throw new Error("браузер не создал PDF");
    return outPdf;
  } finally {
    await srv.close();
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* профиль браузера ещё занят — уберёт система */ }
  }
}

/**
 * PDF в папку, куда пишет и сам агент (outbox чата). Браузер печатает в свою временную папку,
 * а не в outbox: подложенная агентом ссылка на месте <имя>.pdf повела бы запись браузера в
 * чужой файл. В outbox PDF ложится новым файлом (флаг wx ссылку не проходит: появилась
 * снова — отказ, а не запись мимо). Возвращает путь PDF в dir. Временная папка печати
 * убирается с повторами и без ошибки наружу: на Windows её ещё держит выходящий браузер
 * (EBUSY), а PDF к этому времени уже в dir — сбой уборки не делает готовый PDF неудачей.
 */
export async function renderPdfInto(html, dir, name, { render = renderPdf, removeTemp = rmSync, ...options } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "chat-pdf-out-"));
  try {
    const bytes = readFileSync(await render(html, join(tmp, "out.pdf"), options));
    mkdirSync(dir, { recursive: true });
    const out = join(dir, `${name}.pdf`);
    rmSync(out, { force: true });
    writeFileSync(out, bytes, { flag: "wx" });
    return out;
  } finally {
    try { removeTemp(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* ещё занята браузером — уберёт система */ }
  }
}
