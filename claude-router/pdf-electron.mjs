// Печать PDF программой Liver (Electron), когда на компьютере нет Edge, Chrome или Chromium:
// на чистом macOS и Ubuntu их нет, и агент не мог собрать PDF (16.12.2026, аудит систем).
// Запускает pdf-render.mjs; граница та же, что у браузера: страница только с одноразового
// прокси-сервера (все адреса, включая localhost, идут через него), скрипты выключены,
// переходы и новые окна запрещены. Адрес, порт прокси, файл и профиль — в переменных
// LIVER_PDF_URL, LIVER_PDF_PROXY, LIVER_PDF_OUT, LIVER_PDF_PROFILE.

import { app, BrowserWindow } from "electron";
import { writeFileSync } from "node:fs";

import { headlessOzone } from "../console-core/platform/desktop.mjs";

const { LIVER_PDF_URL: url, LIVER_PDF_PROXY: proxy, LIVER_PDF_OUT: out, LIVER_PDF_PROFILE: profile } = process.env;
const fail = (message) => { process.stderr.write(`${message}\n`); app.exit(1); };

if (!url || !proxy || !out || !profile) fail("pdf-electron: не заданы LIVER_PDF_*");
app.setPath("userData", profile);
app.commandLine.appendSwitch("proxy-server", proxy);
app.commandLine.appendSwitch("proxy-bypass-list", "<-loopback>");
app.commandLine.appendSwitch("disable-gpu");
// Linux: печатать и без графического сеанса (служба, ssh).
if (headlessOzone()) app.commandLine.appendSwitch("ozone-platform", "headless");
app.dock?.hide();
setTimeout(() => fail("pdf-electron: не уложился в 50 секунд"), 50_000).unref();

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true, webgl: false, spellcheck: false } });
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.webContents.on("will-redirect", (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  await win.loadURL(url);
  const pdf = await win.webContents.printToPDF({ printBackground: true, displayHeaderFooter: false });
  writeFileSync(out, pdf);
  app.exit(0);
}).catch((error) => fail(`pdf-electron: ${error?.message ?? error}`));
