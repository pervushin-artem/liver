// Движок страниц своей оболочки окна на Windows — WebView2 (console-core/platform/webview2.mjs). Зовёт
// установщик (install/package/windows.iss), после раскладки и до обновления до последней правки:
//   node install/webview2.mjs needed           код 0 — движка нет, его надо поставить; 1 — есть
//   node install/webview2.mjs install <файл>   поставить молча из автономного установщика Microsoft
// Не встал — код 2 и причина; установку это не роняет: Liver откроется прежним окном, а панель при запуске
// попробует сама (console-core/window-shell.mjs). Реестр закрыт политикой — тоже 2: не узнали, есть ли движок.

import { resolve } from "node:path";

import { installWebview, webviewVersion } from "../console-core/platform/webview2.mjs";

const [action, file] = process.argv.slice(2);
try {
  if (action === "needed") process.exitCode = await webviewVersion() ? 1 : 0;
  else if (action === "install" && file) console.log(`WebView2 ${await installWebview(resolve(file))}`);
  else throw new Error("webview2.mjs needed | install <file>");
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
