// Движок страниц своей оболочки окна (docs/АРХИТЕКТУРА.md, «Своя оболочка окна») по системам. На Windows
// это WebView2 от Microsoft: в Windows 11 он есть, на части машин с Windows 10 — нет, и его ставит Liver:
// установщик (install/webview2.mjs) и доставка оболочки (console-core/window-shell.mjs). На macOS WebKit —
// часть системы, на Linux WebKitGTK ставит пакетный менеджер.
//
// Установщик Windows везёт автономный установщик Microsoft внутри себя, с закреплённой sha256. Остальным копиям
// панель берёт у Microsoft маленький загрузчик по постоянной ссылке: за ней всегда нынешний файл, суммы у него
// заранее нет, поэтому до запуска строго проверяется подпись Microsoft.

import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { windowsPowerShellEnv } from "../winps.mjs";
import { ownToken } from "./elevation.mjs";
import { windowsProgram } from "./exec-search.mjs";
import { programRunning } from "./window-shell.mjs";

const run = promisify(execFile);
/** Номер продукта WebView2 у службы обновлений Edge: по нему Microsoft велит узнавать, стоит ли он. */
const CLIENT = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
/** Поставлен для всех (раздел 32-разрядных программ и на 64-разрядной Windows) или для одного человека. */
const KEYS = [["HKLM", "/reg:32"], ["HKCU"]].map(([root, ...view]) => ["query", `${root}\\SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\${CLIENT}`, "/v", "pv", ...view]);
/** Загрузчик качает движок сам (сотни мегабайт): на медленной связи это долго. */
const INSTALL_TIMEOUT_MS = 30 * 60_000;
/** Раздел, который есть в каждой Windows: reg.exe ответил про него — значит, отвечает и про остальные. */
const WINDOWS_KEY = ["query", "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion", "/v", "ProgramFilesDir"];
const FOLDER = "Liver-WebView2-";
/** Загрузчик качается меньше: папка старше, а он в ней не работает — осталась от оборванной установки. */
const LEFTOVER_MS = 30 * 60_000;

/** «Evergreen Bootstrapper» — постоянная ссылка «Get the Link»: https://developer.microsoft.com/microsoft-edge/webview2/ */
export const WEBVIEW_SETUP = Object.freeze({ url: "https://go.microsoft.com/fwlink/p/?LinkId=2124703", file: "MicrosoftEdgeWebview2Setup.exe" });

/** Движок ставит Liver, если его нет: Windows. */
export function webviewByInstaller(platform = process.platform) {
  return platform === "win32";
}

/** Версия из ответа reg.exe query … /v pv или null: пустое и 0.0.0.0 значат «не стоит». */
export function parseWebviewVersion(text) {
  const version = /^\s*pv\s+REG_SZ\s+(\d+(?:\.\d+)+)\s*$/m.exec(String(text))?.[1] ?? null;
  return version === "0.0.0.0" ? null : version;
}

const reg = async (exec, args) => (await exec(windowsProgram("reg.exe"), args, { windowsHide: true, timeout: 15_000 })).stdout;

/** «Program Files» по реестру: переменную окружения человек мог бы подменить. Реестр закрыт — исключение. */
async function programFiles(exec) {
  let text;
  try { text = await reg(exec, WINDOWS_KEY); } catch (error) { throw new Error(`the Windows registry does not answer: ${String(error?.stderr || error?.message).trim()}`, { cause: error }); }
  const dir = /^\s*ProgramFilesDir\s+REG_SZ\s+(.+?)\s*$/m.exec(String(text))?.[1];
  if (!dir) throw new Error("the Windows registry does not name the Program Files folder");
  return dir;
}

/**
 * Версия поставленного WebView2 или null. Реестр не ответил — исключение: «не узнал» — не «нет». Код 1 у
 * reg.exe значит и «нет такого ключа», и «запрещено политикой»; слова — на языке Windows. Поэтому «нет» — только
 * если про раздел, который есть всегда, reg.exe отвечает.
 */
export async function webviewVersion({ exec = run } = {}) {
  for (const args of KEYS) {
    try {
      const version = parseWebviewVersion(await reg(exec, args));
      if (version) return version;
    } catch (error) {
      if (error?.code !== 1) throw error;
    }
  }
  await programFiles(exec);
  return null;
}

/** Подписан ли файл Microsoft, по ответу Get-AuthenticodeSignature: «состояние|владелец сертификата». */
export function signedByMicrosoft(answer) {
  const [state, owner = "", ...rest] = String(answer).trim().split("|");
  // Кавычки — у имён с запятой внутри: в них можно вписать чужое «O=…». У Microsoft их нет.
  return state === "Valid" && !rest.length && !owner.includes('"') && owner.split(", ").includes("O=Microsoft Corporation");
}

/** Подпись файла программы: не Microsoft или испорчена — исключение. */
export async function assertMicrosoftSigned(file, { exec = run } = {}) {
  const script = "$s = Get-AuthenticodeSignature -LiteralPath $env:LIVER_SIGNED_FILE; \"$($s.Status)|$($s.SignerCertificate.Subject)\"";
  const { stdout } = await exec(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, encoding: "utf8", timeout: 120_000, env: { ...windowsPowerShellEnv(), LIVER_SIGNED_FILE: file } });
  if (!signedByMicrosoft(stdout)) throw new Error(`${file}: not signed by Microsoft (${String(stdout).trim()})`);
}

/** Где лежат папки загрузчика: с правами администратора — в Program Files, без них — в home (webviewFolder). */
const folderRoot = (home, { exec, elevated }) => (elevated ? programFiles(exec) : home);
const isElevated = () => ownToken()?.elevated !== false;

/**
 * Убрать папки загрузчика, оставшиеся от оборванных установок. → работает ли загрузчик в одной из них: панель
 * перезапустили посреди установки, а он ставит движок дальше.
 */
export async function sweepWebviewFolders(home, { exec = run, elevated = isElevated(), running = programRunning } = {}) {
  const root = await folderRoot(home, { exec, elevated });
  let busy = false;
  for (const name of readdirSync(root).filter((entry) => entry.startsWith(FOLDER))) {
    const left = join(root, name);
    try {
      if (await running(join(left, WEBVIEW_SETUP.file))) busy = true;
      else if (Date.now() - statSync(left).mtimeMs > LEFTOVER_MS) rmSync(left, { recursive: true, force: true });
    } catch { /* занята — в другой раз */ }
  }
  return busy;
}

/**
 * Папка для загрузчика на одну установку. С правами администратора — в Program Files: обычная программа этого
 * человека не подменит там файл между проверкой подписи и запуском. Без этих прав подменять незачем: чужая
 * программа и так запустит что угодно с теми же — папка в home.
 */
export async function webviewFolder(home, { exec = run, elevated = isElevated() } = {}) {
  return mkdtempSync(join(await folderRoot(home, { exec, elevated }), FOLDER));
}

/**
 * Поставить WebView2 установщиком Microsoft (file), молча: с правами администратора — для всех, без них —
 * для этого человека, без окна UAC. → версия. Судит реестр, а не код выхода: «уже стоит» — тоже не 0.
 */
export async function installWebview(file, { exec = run, version = webviewVersion } = {}) {
  let failure = null;
  try { await exec(file, ["/silent", "/install"], { windowsHide: true, timeout: INSTALL_TIMEOUT_MS, cwd: dirname(windowsProgram("reg.exe")) }); } catch (error) { failure = error; }
  const installed = await version();
  if (!installed) throw new Error(`WebView2: ${failure ? `exit code ${failure.code ?? failure.signal}` : "not installed"}`);
  return installed;
}
