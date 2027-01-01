// Запуск панели: node web-panel/open.mjs [--print-url | --no-browser | --browser] [--no-supervisor].
// Его зовут окно Liver, install\start-panel.ps1 и автозапуск (systemd, LaunchAgent) — прямо, без
// посредника. Поэтому здесь только проверка «прошлое обновление оборвалось»: остальные файлы панели
// могут быть от двух версий сразу, и статический импорт любого из них уронил бы запуск раньше
// проверки. Сама работа — open-panel.mjs.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { openGate } from "../console-core/update-gate.mjs";

const panel = () => import("./open-panel.mjs");
const code = await openGate({ root: join(dirname(fileURLToPath(import.meta.url)), ".."), running: async () => (await panel()).panelRunning() });
if (code !== null) process.exit(code);
await (await panel()).main();
