// Вход в веб-панель: одноразовые коды ссылок входа, сессии и токен вкладки, сверка Host и
// Origin. Как устроена защита — шапка web-panel/server.mjs и docs/БЕЗОПАСНОСТЬ.md.

import { randomBytes, timingSafeEqual } from "node:crypto";

import { dropExpired, setBounded } from "../console-core/bounded.mjs";
import { CLOCK_SKEW_MS, isNonce, parseLaunchAuthorization, sign, signatureMatches } from "./auth.mjs";
import { readBody, send, token } from "./server-http.mjs";

// Метка этого запуска сервера (/api/health): сменилась — значит, отвечает уже новый сервер.
const BOOT_ID = randomBytes(9).toString("base64url");

const CODE_TTL_MS = 60_000;
// Одноразовые коды ссылок входа, ещё не использованные. Живут CODE_TTL_MS; просроченные
// убираются при выдаче нового кода, а разом их не больше MAX_LOGIN_CODES: за минуту человек
// открывает панель ярлыком считанные разы, а сервер живёт неделями и без уборки помнил бы
// каждую выданную и брошенную ссылку. Сверх предела уходит самая старая ссылка.
export const MAX_LOGIN_CODES = 16;
const SESSION_TTL_MS = 12 * 3600_000;

function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

function cookie(req, name) {
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
}

/** runtime.boundPort — порт, на котором слушает сервер (null — ещё не слушает). */
export function createSessions({ tr, secret, clock, samePeer, runtime, sendSignin }) {
  const codes = new Map();      // одноразовый код -> срок (issueLoginCode)
  const usedNonces = new Map(); // nonce запроса ссылки -> до какого времени помнить
  const sessions = new Map();   // id сессии -> { csrf, expires }

  function issueLoginCode() {
    const now = clock();
    dropExpired(codes, now);
    const code = token(18);
    setBounded(codes, code, now + CODE_TTL_MS, MAX_LOGIN_CODES);
    return code;
  }

  function sessionOf(req) {
    const id = cookie(req, "ac_session");
    const session = id && sessions.get(id);
    if (!session) return null;
    if (session.expires < Date.now()) { sessions.delete(id); return null; }
    return session;
  }

  // Сессия вкладки. Cookie у браузера одна на все вкладки, а токен страницы у
  // каждой вкладки свой (sessionStorage). Новый вход ярлыком переписывает cookie,
  // и раньше старая вкладка при обновлении падала в «нет токена сессии страницы»
  // (владелец, 23.11.2026). Поэтому входы одного браузера связаны общей группой:
  // токен вкладки принимается, если его сессия жива и из той же группы, что и
  // cookie. Без cookie (чужой сайт, другой браузер) токен по-прежнему не проходит.
  function tabSessionOf(req, cookieSession) {
    const header = req.headers["x-csrf-token"];
    if (!cookieSession || typeof header !== "string" || !header) return null;
    if (safeEqual(header, cookieSession.csrf)) return cookieSession;
    const now = Date.now();
    for (const [id, candidate] of sessions) {
      if (candidate.expires < now) { sessions.delete(id); continue; }
      if (candidate.group === cookieSession.group && safeEqual(header, candidate.csrf)) return candidate;
    }
    return null;
  }

  function origin() { return `http://127.0.0.1:${runtime.boundPort}`; }

  function hostAllowed(req) {
    return runtime.boundPort !== null && (req.headers.host === `127.0.0.1:${runtime.boundPort}` || req.headers.host === `localhost:${runtime.boundPort}`);
  }

  // Выдача одноразового кода — только по секрету из профиля пользователя (POST /api/launch-code).
  function launchCode(req, res) {
    const auth = parseLaunchAuthorization(req.headers.authorization);
    const now = Date.now();
    for (const [nonce, expires] of usedNonces) if (expires < now) usedNonces.delete(nonce);
    if (!auth || Math.abs(now - auth.ts) > CLOCK_SKEW_MS || usedNonces.has(auth.nonce) ||
        !signatureMatches(sign(secret, "launch-code", auth.ts, auth.nonce), auth.sig)) {
      return send(res, 401, { error: "forbidden" });
    }
    usedNonces.set(auth.nonce, now + 2 * CLOCK_SKEW_MS);   // повтор перехваченного заголовка не пройдёт
    const code = issueLoginCode();
    const link = `${origin()}/login?code=${code}`;
    return send(res, 200, { url: link, proof: sign(secret, "launch-url", auth.nonce, link) });
  }

  // GET /api/health.
  function health(res, url) {
    // Сервер доказывает, что знает секрет, не раскрывая его: подпись над
    // nonce клиента. Подделать её процесс, занявший порт, не может.
    const nonce = url.searchParams.get("nonce") ?? "";
    if (!isNonce(nonce)) return send(res, 400, { error: "nonce required" });
    // boot — метка этого запуска сервера: по ней страница видит, что перезапуск прошёл.
    return send(res, 200, { ok: true, proof: sign(secret, "health", nonce), boot: BOOT_ID });
  }

  /** Одноразовый код — на новую сессию: { csrf, cookie } или { refused: ключ словаря }. */
  async function admit(req, code) {
    const valid = () => codes.get(code) >= clock();
    // Ссылка видна в аргументах браузера, и чужой пользователь компьютера мог открыть её
    // первым. Его попытка код не сжигает: владелец войдёт по этой же ссылке.
    if (valid() && !(await samePeer({ clientPort: req.socket.remotePort, serverPort: runtime.boundPort }))) {
      return { refused: "server.login_other_user" };
    }
    // Пока шла проверка, код мог использовать другой запрос.
    const usable = valid();
    codes.delete(code);
    if (!usable) return { refused: "server.login_link_used" };
    const id = token(32);
    const csrf = token(24);
    const group = sessionOf(req)?.group ?? token(16);   // тот же браузер — та же группа
    // Сессии ушедших вкладок убираются здесь: каждый вход добавляет новую.
    dropExpired(sessions, Date.now(), (session) => session.expires);
    sessions.set(id, { csrf, group, expires: Date.now() + SESSION_TTL_MS });
    return { csrf, cookie: `ac_session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}` };
  }

  // GET /login?code=…: вход по одноразовой ссылке — cookie сессии и токен страницы во фрагменте.
  async function login(req, res, url) {
    const { refused, csrf, cookie: session } = await admit(req, url.searchParams.get("code") ?? "");
    if (refused) return sendSignin(res, 403, refused);
    res.writeHead(303, { Location: `/#k=${csrf}`, "Set-Cookie": session, "Cache-Control": "no-store" });
    return res.end();
  }

  // POST /login {code}: та же ссылка для уже открытой страницы — сессия новая, а страница и начатое
  // на ней остаются (app-api.js, liver:login). Только со своей страницы.
  async function renew(req, res) {
    if (req.headers.origin !== origin()) return send(res, 403, { error: "foreign Origin" });
    const { refused, csrf, cookie: session } = await admit(req, String((await readBody(req, tr))?.code ?? ""));
    if (refused) return send(res, 403, { error: tr(refused) });
    return send(res, 200, { csrf }, { "Set-Cookie": session });
  }

  return { sessionOf, tabSessionOf, origin, hostAllowed, launchCode, health, login, renew };
}
