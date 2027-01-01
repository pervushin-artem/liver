// Своя оболочка окна в веб-панели (console-core/window-shell.mjs): при запуске доставить программу копии,
// у которой её нет, и проверить её на этом компьютере; «Настройки» говорят словами, почему окно не готово.
// Страница о том, что всё в порядке или ещё ставится само, молчит.

import { SHELL_REASONS, retryLater } from "../console-core/window-shell.mjs";
import { webviewCommand } from "../console-core/platform/window-shell.mjs";

const RETRY_MS = 3600_000;

/** windowShell — подмена createPanel ({ ensure, status }); updating() — идёт ли обновление панели. */
export function createWindowShell({ platform, failed }, { windowShell, updating, later = setTimeout }) {
  let job = null;     // идущая доставка: промис её конца
  let retry = null;
  let started = false;

  function run({ fresh = false } = {}) {
    clearTimeout(retry);
    job ??= windowShell.ensure({ fresh, clean: true })
      .then((result) => {
        // Нет сети или ставит другой процесс — пройдёт само; остальное повторит следующий запуск или кнопка.
        if (retryLater(result)) { retry = later(start, RETRY_MS); retry?.unref?.(); }
      })
      .catch((error) => failed("window shell", String(error?.message ?? error)))
      .finally(() => { job = null; });
    return job;
  }

  /** При запуске панели. Идёт обновление — оно ставит программу само. */
  function start() {
    started = true;
    if (!updating()) run();
  }

  function view() {
    const status = windowShell.status();
    if (status.state !== "failed") return { state: status.state, working: Boolean(job) };
    const reason = SHELL_REASONS.includes(status.reason) ? status.reason : "failed";
    return { state: "failed", working: Boolean(job), reason, detail: status.detail ?? "", command: ["library", "engine"].includes(reason) ? webviewCommand(platform) : null };
  }

  // Для обновления панели (server-update.mjs): оно ставит программу новой версии в ту же папку.
  const forUpdate = {
    hold() { clearTimeout(retry); return job; },
    resume() { if (started) start(); },
  };

  const routes = [
    ["GET", /^\/api\/window$/, () => view()],
    // Человек исправил причину (поставил библиотеку, место на диске) — проверить сейчас. Ход страница спрашивает сама.
    ["POST", /^\/api\/window\/check$/, () => { if (!updating()) run({ fresh: true }); return view(); }],
  ];
  return { start, forUpdate, routes };
}
