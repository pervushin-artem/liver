// Остановка и перезапуск веб-панели: «Остановить» (только сервер или всё — агентов,
// планировщик, сервер моделей, консоли) с подсказкой, чем запустить снова; «Включить новую версию».

import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { enqueueCommand, readFleetStatus, validateCommand, waitForCommandResult } from "../console-core/index.mjs";
import { stopDaemon } from "../console-core/timers.mjs";
import { stopModelServer } from "../console-core/model-server/index.mjs";
import { messageOf, panelTranslator } from "../console-core/i18n.mjs";
import { writeStopMark } from "../console-core/panel-stop-mark.mjs";
import { launcherKind } from "../console-core/platform/desktop.mjs";
import { launcherPlan } from "../install/install-desktop.mjs";
import { HttpError } from "./server-errors.mjs";

// Имена, которые даёт установщик (install\install.ps1, install\Открыть панель.cmd).
const SHORTCUT_NAME = "Liver.lnk";
const LAUNCH_FILE = "\u041e\u0442\u043a\u0440\u044b\u0442\u044c \u043f\u0430\u043d\u0435\u043b\u044c.cmd";

/**
 * runtime.boundPort — порт сервера; restartOnce — перезапуск (server-update.mjs); terminals,
 * killProcess, exitProcess, stopMarkDir — подмены createPanel.
 */
export function createLifecycle({ env, tr, failed }, { runtime, terminals, killProcess, exitProcess, stopMarkDir, restartOnce }) {
  // Остановить Liver из панели (владелец, 29.11.2026: «закрыл браузер — агенты всё равно
  // отвечают; нужна кнопка остановки»). agents: true — ещё и всех агентов и планировщик
  // таймеров. Потом сервер выходит сам; запуск — снова ярлыком.
  // Чем запускать снова — у этого человека на этой машине. В программе Liver — её значок
  // (ярлык «Liver» на рабочем столе Windows, Liver.command на macOS, пункт меню Linux —
  // install/install-desktop.mjs), если он поставлен: shortcut — путь к нему. Запасной путь
  // есть всегда: файл запуска в папке панели (Windows) или команда. Страница открыта в
  // браузере (browser) — команда с --browser: значок и файл открыли бы программу, а не браузер.
  function launchHint({ browser = false } = {}) {
    const here = dirname(fileURLToPath(import.meta.url));
    const command = `node "${join(here, "open.mjs")}"`;
    if (browser) return { browser: true, shortcut: null, command: `${command} --browser` };
    const shortcut = installedLauncher();
    if (launcherKind() !== "shortcut") return { browser: false, shortcut, command };
    return { browser: false, shortcut, file: join(here, "..", "install", LAUNCH_FILE) };
  }
  function installedLauncher() {
    if (launcherKind() !== "shortcut") {
      const { path } = launcherPlan({ home: env.HOME || env.USERPROFILE || homedir() });
      return existsSync(path) ? path : null;
    }
    const profile = env.USERPROFILE ?? homedir();
    const desktops = [join(profile, "Desktop"), join(profile, "OneDrive", "Desktop"), join(profile, "OneDrive", "\u0420\u0430\u0431\u043e\u0447\u0438\u0439 \u0441\u0442\u043e\u043b")];
    return desktops.map((d) => join(d, SHORTCUT_NAME)).find((f) => existsSync(f)) ?? null;
  }

  // «Остановить → Всё»: служба одной командой гасит агентов и выходит (quit agents — между
  // остановкой и выходом никто не поднимет агента заново), потом планировщик таймеров и сервер моделей (раньше
  // нельзя: работающая служба подняла бы его снова), консоли, которые остались, и сервер.
  // Codex сохраняет историю до 25 секунд на агента — ждём до трёх минут, а не минуту.
  // Службы нет или она не ответила — агентов остановить некому: страница говорит это прямо,
  // а не «всё остановлено» (agentsStopped).
  async function shutdown({ agents, browser }) {
    const steps = [];
    const run = async (action, value, timeoutMs) => {
      const id = enqueueCommand(env, validateCommand({ action, value }));
      const result = await waitForCommandResult(env, id, { timeoutMs });
      steps.push({ action, ok: Boolean(result?.ok), message: String(result?.message ?? tr("server.shutdown_no_answer")) });
      return Boolean(result?.ok);
    };
    const service = readFleetStatus(env).running;
    const quit = service ? await run("quit", agents ? "agents" : "", agents ? 180_000 : 15_000) : false;
    if (agents) {
      if (stopDaemon(env, { kill: killProcess })) steps.push({ action: "timers", ok: true });
      // Сервер моделей держит гигабайты памяти — «Всё» гасит и его (вместе с llama-server).
      try { if (await stopModelServer(env)) steps.push({ action: "models", ok: true }); } catch (error) { steps.push({ action: "models", ok: false, message: messageOf(error, panelTranslator(env)) }); }
      for (const holder of await terminals.list()) {
        if (!holder.pid) continue;   // tmux: сессии закрывают лаунчеры агентов при остановке
        try { killProcess(holder.pid); steps.push({ action: "console", ok: true, message: holder.id }); } catch (error) {
          if (error.code !== "ESRCH") { steps.push({ action: "console", ok: false, message: tr("server.shutdown_console_left", { name: holder.id, reason: error.message }) }); continue; }
        }
        // Убитый держатель свой файл не уберёт, а его pid достанется другому процессу.
        try { rmSync(holder.statusFile, { force: true }); } catch { /* нет — и хорошо */ }
      }
      if (!service) steps.push({ action: "agents", ok: false, message: tr("server.shutdown_no_service") });
    }
    terminals.close();
    // Остановлен нарочно: программа Liver не поднимает сервер сама (console-core/panel-stop-mark.mjs),
    // в том числе когда «Остановить» нажали во вкладке браузера.
    // Без метки сторож поднимет сервер снова: остановку это не отменяет, но молчать нельзя.
    try { if (runtime.boundPort) writeStopMark(runtime.boundPort, "stop", { dir: stopMarkDir }); } catch (error) { failed("stop mark", String(error?.stack ?? error)); }
    exitProcess();
    return { stopped: true, agents: Boolean(agents), agentsStopped: Boolean(agents) && quit, steps, launch: launchHint({ browser }) };
  }

  const routes = [
    ["POST", /^\/api\/shutdown$/, (body) => shutdown({ agents: body?.agents === true, browser: body?.browser === true })],
    // Панель обновилась на диске, а сервер работает прежней версией: перезапустить сервер и
    // службу тем же путём, что после обновления. Агенты не останавливаются.
    ["POST", /^\/api\/restart$/, async () => {
      try { await restartOnce(); } catch (error) { throw new HttpError(503, messageOf(error, panelTranslator(env))); }
      return { restarting: true };
    }],
  ];

  return { routes };
}
