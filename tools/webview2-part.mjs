// Движок WebView2, который везёт установщик Windows: автономный установщик Microsoft, x64
// (docs/РАЗРАБОТКА.md, «Движок WebView2»). Ссылка Microsoft всегда отдаёт новый файл, поэтому Liver ставит
// закреплённую копию из своего выпуска runtime-webview2-<версия>.
//
//   node tools/webview2-part.mjs <папка>   скачать нынешний файл, проверить подпись, поставить его здесь вместо
//                                          прежнего и напечатать часть webview2 для tools/package-parts.json
//   node tools/webview2-part.mjs --remove  убрать WebView2 с этой машины
//
// Только для машин CI (.github/workflows/webview2.yml, release.yml): WebView2 на них убирается и ставится заново.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { isMain } from "../console-core/platform/is-main.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { installWebview, webviewVersion } from "../console-core/platform/webview2.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";

/** «Evergreen Standalone Installer», x64 — https://developer.microsoft.com/microsoft-edge/webview2/ */
const LATEST = "https://go.microsoft.com/fwlink/?linkid=2124701";
const FILE = "MicrosoftEdgeWebView2RuntimeInstallerX64.exe";
const RELEASES = "https://github.com/pervushin-artem/liver/releases/download/";

/** Подписан ли файл Microsoft, по ответу Get-AuthenticodeSignature: «состояние|владелец сертификата». */
export const signedByMicrosoft = (answer) => /^Valid\|(?:.*, )?O=Microsoft Corporation(?:,|$)/.test(String(answer).trim());

/** Подпись файла программы: не Microsoft или испорчена — исключение. */
export function assertMicrosoftSigned(file) {
  const script = "$s = Get-AuthenticodeSignature -LiteralPath $env:LIVER_SIGNED_FILE; \"$($s.Status)|$($s.SignerCertificate.Subject)\"";
  const answer = execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, encoding: "utf8", env: { ...windowsPowerShellEnv(), LIVER_SIGNED_FILE: file } });
  if (!signedByMicrosoft(answer)) throw new Error(`${file}: подпись не Microsoft (${answer.trim()})`);
}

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
  assertMicrosoftSigned(file);
  await removeWebview();
  const version = await installWebview(file);
  const sha256 = createHash("sha256").update(readFileSync(file)).digest("hex");
  return { version, base: `${RELEASES}runtime-webview2-${version}/`, source: response.url, "win32-x64": [FILE, sha256] };
}

if (isMain(import.meta.url)) {
  if (!process.env.CI) throw new Error("только для CI");
  const [arg] = process.argv.slice(2);
  if (arg === "--remove") await removeWebview();
  else if (arg) console.log(JSON.stringify({ webview2: await pin(arg) }, null, 2));
  else throw new Error("webview2-part.mjs <папка> | --remove");
}
