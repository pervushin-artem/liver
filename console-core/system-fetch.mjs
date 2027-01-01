// Запрос в интернет тем же путём, каким туда ходит git (console-core/platform/git-proxy.mjs): прокси из
// переменных окружения, из настроек git или системы Windows. Встроенный fetch прокси не знает вовсе, а на
// рабочем компьютере без прокси часто не скачать ничего. Им скачивает console-core/download.mjs. Логин и пароль
// прокси в текст ошибки не попадают: он уходит в файлы состояния, на страницу и в журнал.
//
// Ответ — обычный Response. Сертификатам системы верит, только если своим проверить не вышло: антивирус и
// прокси организации подписывают соединение своим корнем, который лежит в хранилище системы.

import http from "node:http";
import https from "node:https";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

import { gitRunner } from "./git-exec.mjs";
import { downloadProxyEnv } from "./platform/git-proxy.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 10;
const NO_BODY = new Set([204, 205, 304]);
/** Прокси узнаётся запуском программ: помнить его, пока качаются соседние части. */
const PROXY_TTL_MS = 5 * 60_000;
const UNKNOWN_ISSUER = new Set(["UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT"]);
const LOOPBACK = /^(?:localhost|127\.[\d.]+|\[::1\])$/;

const proxies = new Map(); // источник → { at, env: промис }
let systemRoots = null;    // понадобились сертификаты системы — дальше верить и им

function proxyEnvOf({ origin, hostname }) {
  if (LOOPBACK.test(hostname)) return {};
  const known = proxies.get(origin);
  if (known && Date.now() - known.at < PROXY_TTL_MS) return known.env;
  const env = downloadProxyEnv(`${origin}/`, { git: gitRunner(REPO) });
  proxies.set(origin, { at: Date.now(), env });
  return env;
}

function send(url, { headers, signal, proxyEnv }) {
  const lib = url.protocol === "https:" ? https : http;
  // proxyEnv понимает Node 22.21 и новее (свой в установщике — такой); прежний пойдёт напрямую.
  const agent = new lib.Agent({ proxyEnv, ...(systemRoots ? { ca: systemRoots } : {}) });
  return new Promise((done, fail) => {
    lib.request(url, { headers, signal, agent }, done).on("error", fail).end();
  });
}

async function sendTrusting(url, options) {
  try { return await send(url, options); } catch (error) {
    if (systemRoots || !UNKNOWN_ISSUER.has(error.code) || !tls.getCACertificates) throw error;
    systemRoots = [...tls.getCACertificates("default"), ...tls.getCACertificates("system")];
    return send(url, options);
  }
}

/**
 * Та же ошибка без логинов и паролей из адресов. Новая, а не исправленная: прежний текст остался бы в stack и в
 * полях, которые Node добавляет к отказу прокси. Слов нет (AggregateError) — слова первой из её причин.
 */
function withoutLogins(error, proxies) {
  let text = String(error?.message || error?.errors?.[0]?.message || error);
  for (const proxy of proxies) text = text.replaceAll(proxy, proxy.slice(proxy.lastIndexOf("@") + 1)); // пароль бывает и с пробелом
  const cause = error?.cause ? { cause: withoutLogins(error.cause, proxies) } : {};
  return Object.assign(new Error(text.replace(/([a-z][a-z\d+.-]*:\/\/)\S*@/gi, "$1").replace(/[^\s/"'`]+:\S*@/g, ""), cause), error?.code ? { code: error.code } : {});
}

/** Как fetch для GET. proxyOf — подмена: адрес (URL) → переменные прокси. */
export async function systemFetch(url, { proxyOf = proxyEnvOf, ...options } = {}) {
  const used = new Set();
  const noted = async (at) => {
    const env = await proxyOf(at);
    for (const proxy of Object.values(env).filter(Boolean)) used.add(proxy);
    return env;
  };
  try { return await follow(url, { ...options, proxyOf: noted }); } catch (error) { throw withoutLogins(error, used); }
}

async function follow(url, { headers = {}, signal = null, proxyOf }) {
  let at = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const answer = await sendTrusting(at, { headers, signal: signal ?? undefined, proxyEnv: await proxyOf(at) });
    const next = REDIRECTS.has(answer.statusCode) ? answer.headers.location : null;
    if (!next) {
      const list = Object.entries(answer.headers).flatMap(([name, value]) => [value].flat().map((one) => [name, one]));
      if (NO_BODY.has(answer.statusCode)) answer.resume();
      return new Response(NO_BODY.has(answer.statusCode) ? null : Readable.toWeb(answer), { status: answer.statusCode, headers: list });
    }
    answer.resume();
    const to = new URL(next, at);
    if (at.protocol === "https:" && to.protocol !== "https:") throw new Error(`${at.host}: redirect to an unprotected address`);
    at = to;
  }
  throw new Error(`${at.host}: too many redirects`);
}
