// «Настройки» → «Права администратора (Windows)»: что сейчас (console-core/elevation.mjs,
// elevationState) и выключатель. Права меняются только у нового процесса, поэтому после
// переключения — перезапуск панели (web-panel/restart.mjs сам уходит в задачу Планировщика
// заданий). Включить — под кодом 2FA, если он включён: это права администратора агентам.
// Окно UAC Windows показывает человеку сама; сервер ждёт его ответа, не останавливая цикл событий.

import { elevationFacts, elevationState, setElevation } from "../console-core/elevation.mjs";
import { messageOf, panelTranslator } from "../console-core/i18n.mjs";
import { DESKTOP_DIR, desktopProgram } from "./open-panel.mjs";
import { HttpError } from "./server-errors.mjs";

/** elevation — подмена createPanel ({ facts, set }); restartOnce — перезапуск (server-update.mjs). */
export function createElevation({ env, tr, platform }, { elevateIfEnrolled, restartOnce, elevation = { facts: elevationFacts, set: setElevation } }) {
  const appDir = DESKTOP_DIR;
  const facts = () => elevation.facts({ appDir, env, platform });
  const view = (f = facts()) => ({ supported: f.supported, state: elevationState(f), wanted: f.wanted, autostart: Boolean(f.logon) });
  let busy = false;

  async function change(on, session) {
    const before = facts();
    if (!before.supported) throw new HttpError(400, tr("server.elevation.unsupported"));
    const state = elevationState(before);
    // Уже так — ничего не делать (повторное нажатие, вторая вкладка).
    if ((on && state === "on") || (!on && state === "off")) return { ...view(before), restarting: false };
    if (on) elevateIfEnrolled(session);
    if (busy) throw new HttpError(409, tr("server.elevation.busy"));
    busy = true;
    try {
      // Задача уже даёт права, а панель запущена без неё, — достаточно перезапуска.
      if (!(on && state === "restart")) {
        const result = await elevation.set(on, { appDir, program: desktopProgram(platform), env, platform, describe: (kind) => tr(`server.elevation.task_${kind}`) });
        if (!result.ok) throw new HttpError(result.reason === "declined" ? 409 : 400, tr(`server.elevation.${result.reason ?? "failed"}`, { code: result.code ?? "", detail: result.detail ?? "" }));
      }
    } finally { busy = false; }
    try { await restartOnce(); } catch (error) { return { ...view(), restarting: false, restartError: messageOf(error, panelTranslator(env)) }; }
    return { ...view(), restarting: true };
  }

  const routes = [
    ["GET", /^\/api\/elevation$/, () => view()],
    ["PUT", /^\/api\/elevation$/, (body, _, session) => change(body?.on === true, session)],
  ];
  return { routes };
}
