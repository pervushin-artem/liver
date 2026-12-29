// Прокси для сетевых команд git (обновление, console-core/git-exec.mjs). На Windows git не берёт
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

const PROXY_VARS = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"];

/**
 * Переменные для сетевых команд git: на Windows — прокси системы, если у git нет своего
 * (http.proxy, в том числе для адреса) и HTTPS_PROXY не задан. На Linux и macOS — ничего:
 * там прокси приходит переменными окружения, и git их берёт сам.
 */
export async function gitProxyEnv({ git, env = process.env, platform = process.platform, systemProxy = windowsSystemProxy } = {}) {
  if (platform !== "win32" || PROXY_VARS.some((name) => env[name])) return {};
  let url = "https://github.com/";
  try { url = (await git(["remote", "get-url", "origin"])) || url; } catch { /* адрес по умолчанию */ }
  // Без имени и токена (https://user:token@…): адрес попадёт в строку команды PowerShell.
  url = url.replace(/^(https?:\/\/)[^/@]*@/i, "$1");
  if (!/^https?:\/\//i.test(url)) return {};   // ssh и папки — прокси HTTP ни при чём
  if (await git(["config", "--get-urlmatch", "http.proxy", url]).then(() => true, () => false)) return {};
  let proxy = "";
  try { proxy = await systemProxy(url); } catch { proxy = ""; }
  return proxy ? { HTTPS_PROXY: proxy } : {};
}
