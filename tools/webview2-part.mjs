// Движок WebView2, который везёт установщик Windows: автономный установщик Microsoft, x64
// (docs/РАЗРАБОТКА.md, «Движок WebView2»). Ссылка Microsoft всегда отдаёт новый файл, поэтому таблица закрепляет
// адрес нынешнего и его sha256.
//
//   node tools/webview2-part.mjs <папка>   скачать нынешний файл, проверить подпись, поставить его здесь вместо
//                                          прежнего и напечатать часть webview2 для tools/package-parts.json
//   node tools/webview2-part.mjs --remove  убрать WebView2 с этой машины
//
// Только для машин CI (.github/workflows/webview2.yml, release.yml): WebView2 на них убирается и ставится заново.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { isMain } from "../console-core/platform/is-main.mjs";
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке
import { assertMicrosoftSigned, installWebview, webviewVersion } from "../console-core/platform/webview2.mjs";

/** «Evergreen Standalone Installer», x64 — https://developer.microsoft.com/microsoft-edge/webview2/ */
const LATEST = "https://go.microsoft.com/fwlink/?linkid=2124701";
const FILE = "MicrosoftEdgeWebView2RuntimeInstallerX64.exe";

/** Убрать WebView2, поставленный для всех: своим установщиком, как его убрал бы Windows. */
async function removeWebview() {
  const version = await webviewVersion();
  if (!version) return;
  const setup = join(process.env["ProgramFiles(x86)"], "Microsoft", "EdgeWebView", "Application", version, "Installer", "setup.exe");
  try { execFileSync(setup, ["--uninstall", "--msedgewebview", "--system-level", "--force-uninstall"], { windowsHide: true, stdio: "inherit", timeout: 300_000 }); } catch (error) { if (error.status === null || error.code === "ENOENT") throw error; } // код бывает и не 0 — судит реестр
  for (let i = 0; i < 60 && await webviewVersion(); i++) await sleep(1000);
  if (await webviewVersion()) throw new Error(`WebView2 ${version} не убрался`);
  console.error(`WebView2 ${version}: убран`);
}

async function pin(dir) {
  const response = await fetch(LATEST);
  if (!response.ok) throw new Error(`${LATEST}: HTTP ${response.status}`);
  const file = resolve(dir, FILE); // установщик запускается не из этой папки
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, Buffer.from(await response.arrayBuffer()));
  await assertMicrosoftSigned(file);
  await removeWebview();
  const version = await installWebview(file);
  const sha256 = createHash("sha256").update(readFileSync(file)).digest("hex");
  const { origin, pathname } = new URL(response.url);
  if (basename(pathname) !== FILE) throw new Error(`${response.url}: а ожидался ${FILE}`);
  return { version, base: `${origin}${pathname.slice(0, -FILE.length)}`, "win32-x64": [FILE, sha256] };
}

if (isMain(import.meta.url)) {
  if (!process.env.CI) throw new Error("только для CI");
  const [arg] = process.argv.slice(2);
  if (arg === "--remove") await removeWebview();
  else if (arg) console.log(JSON.stringify({ webview2: await pin(arg) }, null, 2));
  else throw new Error("webview2-part.mjs <папка> | --remove");
}
