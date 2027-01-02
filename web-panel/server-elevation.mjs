// «Настройки» → «Права администратора (Windows)»: что сейчас (console-core/elevation.mjs,
// elevationState) и выключатель. Права меняются только у нового процесса, поэтому после
// переключения — перезапуск панели (web-panel/restart.mjs сам уходит в задачу Планировщика
// заданий). Включить — под кодом 2FA, если он включён: это права администратора агентам.
// Окно UAC Windows показывает человеку сама; сервер ждёт его ответа, не останавливая цикл событий.

import { elevationFactsSoon, elevationState, refusalText, setElevation } from "../console-core/elevation.mjs";
import { messageOf, panelTranslator } from "../console-core/i18n.mjs";
import { DESKTOP_DIR, desktopProgram } from "./open-panel.mjs";
import { HttpError } from "./server-errors.mjs";

/** elevation — подмена createPanel ({ facts, set }); restartOnce — перезапуск (server-update.mjs). */
export function createElevation({ env, tr, platform, failed }, { elevateIfEnrolled, restartOnce, elevation = { facts: elevationFactsSoon, set: setElevation } }) {
  const appDir = DESKTOP_DIR;
  const facts = () => elevation.facts({ appDir, env, platform });
  // Права меняются прямо сейчас — чего ждём: "tasks", "program" или "answer" (setElevation, onStep); null — нет.
  let doing = null;
  let before = null; // каким всё было, когда начали менять: страница спрашивает раз в секунду, задачи читать незачем
  const view = (f) => ({ supported: f.supported, state: elevationState(f), wanted: f.wanted, autostart: Boolean(f.logon), doing });

  async function change(on, session) {
    const now = await facts();
    if (!now.supported) throw new HttpError(400, tr("server.elevation.unsupported"));
    const state = elevationState(now);
    // Уже так — ничего не делать (повторное нажатие, вторая вкладка).
    if ((on && state === "on") || (!on && state === "off")) return { ...view(now), restarting: false };
    if (on) elevateIfEnrolled(session);
    if (doing) throw new HttpError(409, tr("server.elevation.busy"));
    before = now;
    doing = "tasks";
    try {
      // Задача уже даёт права, а панель запущена без неё, — достаточно перезапуска.
      if (!(on && state === "restart")) {
        const result = await elevation.set(on, { appDir, program: desktopProgram(platform), env, platform, describe: (kind) => tr(`server.elevation.task_${kind}`), onStep: (step) => { doing = step; } });
        if (!result.ok) {
          if (result.reason !== "declined") failed("elevation", [result.reason, result.code, result.detail].filter(Boolean).join(": "));
          throw new HttpError(result.reason === "declined" ? 409 : 400, refusalText(tr, result));
        }
      }
    } finally { doing = null; }
    try { await restartOnce(); } catch (error) { return { ...view(await facts()), restarting: false, restartError: messageOf(error, panelTranslator(env)) }; }
    return { ...view(await facts()), restarting: true };
  }

  const routes = [
    ["GET", /^\/api\/elevation$/, async () => view(doing ? before : await facts())],
    ["PUT", /^\/api\/elevation$/, (body, _, session) => change(body?.on === true, session)],
  ];
  return { routes };
}
