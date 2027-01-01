// Открыть Liver заново другим окном («Настройки» → «Окно Liver», server-window.mjs). Страница просит своё окно
// закрыться (или оболочка закрывается сама: окна ей не показать, shell/answers.mjs), и этот отдельный процесс ждёт его выхода: два окна сразу не работают. Не вышло само — закрывает.
// Агенты, служба и сервер панели живут отдельно и этого не замечают.

import { setTimeout as pause } from "node:timers/promises";

import { isMain } from "../console-core/platform/is-main.mjs";
import { createWindowRuns } from "../console-core/window-runs.mjs";
import { closeDesktopWindow, desktopWindowOpen, openDesktopApp } from "./open-panel.mjs";

const LEAVE_MS = 10_000;

/** → открыто ли заново: прежнее окно не закрылось — второе не открывается. Подмены — для проверок. */
export async function reopenWindow({ open = openDesktopApp, isOpen = desktopWindowOpen, close = closeDesktopWindow, leaveMs = LEAVE_MS, stepMs = 300 } = {}) {
  for (const until = Date.now() + leaveMs; isOpen() && Date.now() < until;) await pause(stepMs);
  if ((await close()).left.length) return false;
  open();
  return true;
}

if (isMain(import.meta.url)) {
  const open = () => {
    // Записью, а не параметром: запуск задачей с правами администратора параметров не передаёт.
    if (process.argv.includes("--previous")) createWindowRuns().askPrevious();
    openDesktopApp({ args: process.argv.includes("--hidden") ? ["--hidden"] : [] });
  };
  process.exitCode = await reopenWindow({ open }) ? 0 : 1;
}
