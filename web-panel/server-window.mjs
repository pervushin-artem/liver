// Своя оболочка окна в веб-панели (console-core/window-shell.mjs): при запуске доставить программу копии,
// у которой её нет, и проверить её на этом компьютере; «Настройки» → «Окно Liver» — каким окном открывать
// (newWindow в settings.json, действует со следующего открытия: desktop/handover.mjs) и почему новое не готово.

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { readNewWindow, writeNewWindow } from "../console-core/i18n.mjs";
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке
import { nodeChildEnv } from "../console-core/platform/programs.mjs";
import { SHELL_REASONS, retryLater } from "../console-core/window-shell.mjs";
import { screenKnown, webviewCommand } from "../console-core/platform/window-shell.mjs";
import { HttpError } from "./server-errors.mjs";
import { writeWindowView } from "./window-view.mjs";

const RETRY_MS = 3600_000;
/** Столько обновление ждёт, пока отменённая доставка отпустит папку; установку движка не ждёт. */
const HOLD_MS = 5_000;

/** Открыть Liver заново отдельным процессом (reopen-window.mjs): запустился — окну можно закрываться. */
function reopenLiver(env) {
  return new Promise((done, fail) => {
    const script = join(dirname(fileURLToPath(import.meta.url)), "reopen-window.mjs");
    const child = spawn(process.execPath, [script], { detached: true, stdio: "ignore", windowsHide: true, env: nodeChildEnv(env) });
    child.once("error", fail).once("spawn", () => { child.unref(); done(); });
  });
}

/** windowShell — подмена createPanel ({ ensure, status }); updating() — идёт ли обновление панели. */
export function createWindowShell({ env, tr, platform, failed }, { windowShell, updating, later = setTimeout, reopen = reopenLiver }) {
  let job = null;     // идущая доставка: промис её конца
  let cancel = null;  // её отмена
  let again = false;  // отменённую просили продолжить, пока она ещё сворачивалась
  let retry = null;
  let started = false;

  function run({ fresh = false } = {}) {
    clearTimeout(retry);
    if (job) { again ||= cancel.signal.aborted; return job; }
    cancel = new AbortController();
    job = windowShell.ensure({ fresh, clean: true, signal: cancel.signal })
      .then((result) => {
        // Нет сети или ставит другой процесс — пройдёт само; остальное повторит следующий запуск или кнопка.
        if (retryLater(result)) { retry = later(start, RETRY_MS); retry?.unref?.(); }
      })
      .catch((error) => failed("window shell", String(error?.message ?? error)))
      .finally(() => { job = null; if (again) { again = false; start(); } });
    return job;
  }

  /** При запуске панели. Идёт обновление — оно ставит программу само. */
  function start() {
    started = true;
    if (!updating()) run();
  }

  function view() {
    const status = windowShell.status();
    // Панель подняла служба, которой экрана не видно, — открыть окно отсюда нельзя: его откроет человек.
    const now = { state: status.state, working: Boolean(job), on: readNewWindow(env), canReopen: screenKnown(platform, env) && !updating() };
    if (status.state !== "failed") return now;
    const reason = SHELL_REASONS.includes(status.reason) ? status.reason : "failed";
    return { ...now, reason, detail: status.detail ?? "", command: ["library", "engine"].includes(reason) ? webviewCommand(platform) : null };
  }

  /** Выбор окна и вид страницы, с которым человек его меняет (window-view.mjs). */
  function choose(body) {
    if (typeof body?.on !== "boolean") throw new HttpError(400, tr("settings.window.bad_request"));
    const stamp = writeWindowView(env, body.view);
    writeNewWindow(env, body.on);
    return { ...view(), stamp };
  }

  // Для обновления панели (server-update.mjs): оно ставит программу новой версии в ту же папку. Идущая доставка
  // отменяется, а не держит обновление; ставится движок страниц — ставится дальше, обновлению он не нужен.
  const forUpdate = {
    async hold() {
      clearTimeout(retry);
      if (!job) return;
      again = false;
      cancel.abort();
      let limit = null;
      await Promise.race([job, new Promise((ok) => { limit = setTimeout(ok, HOLD_MS); })]);
      clearTimeout(limit);
    },
    resume() { if (started) start(); },
  };

  const routes = [
    ["GET", /^\/api\/window$/, () => view()],
    ["PUT", /^\/api\/window$/, (body) => choose(body)],
    ["POST", /^\/api\/window\/reopen$/, async () => {
      if (updating()) throw new HttpError(409, tr("update.busy"));
      await reopen(env);
      return { ok: true };
    }],
    // Человек исправил причину (поставил библиотеку, место на диске) — проверить сейчас. Ход страница спрашивает сама.
    ["POST", /^\/api\/window\/check$/, () => { if (!updating()) run({ fresh: true }); return view(); }],
  ];
  return { start, forUpdate, routes };
}
