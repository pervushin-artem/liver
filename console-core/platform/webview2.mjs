// Движок страниц своей оболочки окна (docs/АРХИТЕКТУРА.md, «Своя оболочка окна») по системам. На Windows
// это WebView2 от Microsoft: в Windows 11 он есть, на части машин с Windows 10 — нет, и его ставит Liver:
// установщик (install/webview2.mjs) и доставка оболочки (console-core/window-shell.mjs). На macOS WebKit —
// часть системы, на Linux WebKitGTK ставит пакетный менеджер.

import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { promisify } from "node:util";

import { windowsProgram } from "./exec-search.mjs";

const run = promisify(execFile);
/** Номер продукта WebView2 у службы обновлений Edge: по нему Microsoft велит узнавать, стоит ли он. */
const CLIENT = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
/** Поставлен для всех (раздел 32-разрядных программ и на 64-разрядной Windows) или для одного человека. */
const KEYS = [["HKLM", "/reg:32"], ["HKCU"]].map(([root, ...view]) => ["query", `${root}\\SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\${CLIENT}`, "/v", "pv", ...view]);
const INSTALL_TIMEOUT_MS = 10 * 60_000;

/** Движок ставит Liver, если его нет: Windows. */
export function webviewByInstaller(platform = process.platform) {
  return platform === "win32";
}

/** Версия из ответа reg.exe query … /v pv или null: пустое и 0.0.0.0 значат «не стоит». */
export function parseWebviewVersion(text) {
  const version = /^\s*pv\s+REG_SZ\s+(\d+(?:\.\d+)+)\s*$/m.exec(String(text))?.[1] ?? null;
  return version === "0.0.0.0" ? null : version;
}

/** Версия поставленного WebView2 или null. Реестр не ответил — исключение: «не узнал» — не «нет». */
export async function webviewVersion({ exec = run } = {}) {
  for (const args of KEYS) {
    try {
      const version = parseWebviewVersion((await exec(windowsProgram("reg.exe"), args, { windowsHide: true, timeout: 15_000 })).stdout);
      if (version) return version;
    } catch (error) {
      if (error?.code !== 1) throw error; // 1 — такого ключа нет
    }
  }
  return null;
}

/**
 * Поставить WebView2 автономным установщиком Microsoft (file), молча: с правами администратора — для всех,
 * без них — для этого человека, без окна UAC. → версия. Судит реестр, а не код выхода: «уже стоит» — тоже не 0.
 */
export async function installWebview(file, { exec = run, version = webviewVersion } = {}) {
  let failure = null;
  try { await exec(file, ["/silent", "/install"], { windowsHide: true, timeout: INSTALL_TIMEOUT_MS, cwd: tmpdir() }); } catch (error) { failure = error; }
  const installed = await version();
  if (!installed) throw new Error(`WebView2: ${failure ? `exit code ${failure.code ?? failure.signal}` : "not installed"}`);
  return installed;
}
