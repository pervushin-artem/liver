// Прокси для сетевых команд git (обновление, console-core/git-exec.mjs) и для скачивания частей
// (console-core/system-fetch.mjs): один и тот же. На Windows git не берёт
// прокси системы (его берут браузер и PowerShell, а установщик проверяет сеть так же:
// install/package/check-online.ps1), поэтому прокси системы для адреса GitHub передаётся git
// переменной HTTPS_PROXY — если у git нет своего (http.proxy) и переменная не задана. На Linux и
// macOS прокси приходит переменными окружения, и git их берёт сам.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { windowsProgram } from "./exec-search.mjs";
import { windowsPowerShellEnv } from "../winps.mjs";

const run = promisify(execFile);

/**
 * Прокси системы Windows для адреса url ("" — без прокси). GetSystemWebProxy понимает и
 * ручной прокси, и автонастройку (PAC/WPAD) — как Invoke-WebRequest и браузер.
 */
export async function windowsSystemProxy(url) {
  if (!/^https?:\/\/[^\s'"`$]+$/i.test(url)) return "";
  const script = `$u=[Uri]'${url}'; $p=[Net.WebRequest]::GetSystemWebProxy().GetProxy($u); if ($p -and $p.Authority -ne $u.Authority) { $p.AbsoluteUri }`;
  const { stdout } = await run(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
    encoding: "utf8", windowsHide: true, timeout: 20_000, env: windowsPowerShellEnv(),
  });
  return stdout.trim().replace(/\/$/, "");
}

/** Адрес прокси для Node: без схемы — http://, как у git. Испорченный или не HTTP (socks) — "": идём напрямую. */
function httpProxy(text) {
  const value = String(text ?? "").trim();
  if (!value) return "";
  const address = value.includes("://") ? value : `http://${value}`;
  try { return /^https?:$/.test(new URL(address).protocol) ? address : ""; } catch { return ""; } // не адрес
}

/** Адрес из NO_PROXY — мимо прокси. Как у curl, которым ходит git: имя — вместе с поддоменами, «*» — всё. */
function pastProxy(url, list) {
  const { hostname, port, protocol } = new URL(url);
  const usual = protocol === "https:" ? "443" : "80";
  return String(list ?? "").toLowerCase().split(/[\s,]+/).filter(Boolean).some((entry) => {
    const [, name, only] = /^(.*?)(?::(\d+))?$/.exec(entry.replace(/^\*?\./, ""));
    return entry === "*" || ((!only || only === (port || usual)) && (hostname === name || hostname.endsWith(`.${name}`)));
  });
}

const PROXY_VARS = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"];
const proxyInEnv = (env) => PROXY_VARS.some((name) => env[name]);
/** Свой прокси git для адреса (http.proxy, в том числе http.<адрес>.proxy); не задан — null, пусто — «без прокси». */
const proxyOfGit = (git, url) => git(["config", "--get-urlmatch", "http.proxy", url]).then((value) => String(value ?? "").trim(), () => null);
/** Прокси системы: только Windows, не узнали — "". */
const proxyOfSystem = async (systemProxy, url) => { try { return await systemProxy(url); } catch { return ""; } }; // без прокси — как ходили бы и без вопроса

/**
 * Переменные для сетевых команд git: на Windows — прокси системы, если у git нет своего
 * (http.proxy, в том числе для адреса) и HTTPS_PROXY не задан. На Linux и macOS — ничего:
 * там прокси приходит переменными окружения, и git их берёт сам.
 */
export async function gitProxyEnv({ git, env = process.env, platform = process.platform, systemProxy = windowsSystemProxy } = {}) {
  if (platform !== "win32" || proxyInEnv(env)) return {};
  let url = "https://github.com/";
  try { url = (await git(["remote", "get-url", "origin"])) || url; } catch { /* адрес по умолчанию */ }
  // Без имени и токена (https://user:token@…): адрес попадёт в строку команды PowerShell.
  url = url.replace(/^(https?:\/\/)[^/@]*@/i, "$1");
  if (!/^https?:\/\//i.test(url)) return {};   // ssh и папки — прокси HTTP ни при чём
  if (await proxyOfGit(git, url) !== null) return {};
  const proxy = await proxyOfSystem(systemProxy, url);
  return proxy ? { HTTPS_PROXY: proxy } : {};
}

/**
 * Прокси для скачивания с адреса url (console-core/system-fetch.mjs) — в том же порядке, что у git: http.proxy
 * из его настроек, переменные окружения (http_proxy — только для адресов http), на Windows — система; NO_PROXY
 * действует на все. → { HTTP_PROXY, HTTPS_PROXY } или {} — напрямую. Не бросает. Отличие от git: прокси socks и
 * подсети (10.0.0.0/8) в NO_PROXY не понимаются — с socks запрос идёт напрямую, с подсетью — через прокси.
 */
export async function downloadProxyEnv(url, { git, env = process.env, platform = process.platform, systemProxy = windowsSystemProxy } = {}) {
  const from = (...names) => names.map((name) => env[name]).find(Boolean);
  if (pastProxy(url, from("no_proxy", "NO_PROXY"))) return {};
  const named = await proxyOfGit(git, url)
    ?? from(...(url.startsWith("https:") ? ["https_proxy", "HTTPS_PROXY"] : ["http_proxy"]), "all_proxy", "ALL_PROXY")
    ?? (platform === "win32" ? await proxyOfSystem(systemProxy, url) : "");
  const proxy = httpProxy(named);
  return proxy ? { HTTP_PROXY: proxy, HTTPS_PROXY: proxy } : {};
}
