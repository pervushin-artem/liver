// Управление компьютером для агента (просьба владельца 02.12.2026: «чтобы любой агент по
// моему запросу мог пользоваться компьютером»): снимок экрана, мышь, клавиатура.
//
// Кто может: в режиме «сессия на чат» — только сессия лички владельца (роутер router.mjs и
// права сессии session-runner.mjs); в общем режиме — агент, которому может писать один
// владелец (console-core/computer-access.mjs). Здесь — только как сделать.
//
// Координаты. Модель видит уменьшенный снимок одного монитора и называет точки в его
// пикселях; модуль переводит их в настоящие (физические пиксели общего рабочего стола).
// Поэтому любое действие с координатами — после снимка: без него не с чем сверять.
//
// Драйверы: Windows — computer-win.ps1 (процесс PowerShell, пока он нужен, — computer-helper.mjs;
// ничего ставить не нужно); Linux — xdotool и ImageMagick (только X11); macOS — screencapture, sips и
// cliclick (brew install cliclick).
//
// Как владелец забирает управление. Windows: ввод человека перехвачен, на экране плашка,
// Ctrl+Esc — забрать. Linux и macOS перехватить ввод без прав администратора не дают,
// поэтому там (ownerGuard) та же плашка, свечение по краям и курсор агента — окном Electron
// программы Liver (computer-overlay.mjs, с 16.12.2026), Ctrl+Esc тоже забирает управление,
// а ещё — просто движение мыши: курсор не там, где его оставил агент, — агент остановлен до
// нового сообщения владельца. Нет Electron (копия из git) — вместо плашки уведомление.
//
// Игры (просьба владельца 04.12.2026): относительный сдвиг мыши (computer_move_by — игры
// читают движение, а не место курсора), удержание клавиш и кнопок между вызовами
// (computer_hold / computer_release: нажал, смотрит снимки, отпускает, когда решит) и серия
// действий одним вызовом (computer_sequence). Зажатое никогда не остаётся зажатым: его
// отпускает драйвер при computer_done, через 30 секунд без действий, когда владелец забирает
// управление и когда драйвер или сессия заканчиваются.
//
// Компьютер один на всех агентов (просьба владельца 27.12.2026): первое действие берёт аренду
// (console-core/computer-lease.mjs), занят другим агентом — отказ с тем, кто держит и как его
// спросить; computer_status — кто за компьютером, computer_wait — очередь с письмом панели,
// когда освободится.
//
// Этот файл — сессия управления (createComputer): собирает модули computer-*.mjs, решает, пустить
// ли вызов (аренда, остановка владельцем), и даёт прежние имена другим модулям и тестам. Карта
// модулей — docs/ЧАТЫ.md, «Код управления компьютером».

import { FALLBACK, readLanguage, translator } from "../console-core/i18n.mjs";
import { createActions } from "./computer-actions.mjs";
import { KEEP_MS, STOPPED_TEXT } from "./computer-defs.mjs";
import { createFocus } from "./computer-focus.mjs";
import { createHeld } from "./computer-held.mjs";
import { ownerIdleReader, platformDriver } from "./computer-platform.mjs";
import { warnDefault } from "./computer-process.mjs";
import { createReserve } from "./computer-reserve.mjs";
import { createShots } from "./computer-shots.mjs";
import { createStop } from "./computer-stop.mjs";

// Тестам и другим модулям — прежние имена отсюда.
export {
  COMPUTER_TOOLS, COMPUTER_TOOL_DEFS, FULL_MAX, KEEP_MS, LEASE_TOOLS, MAX_DELTA, MAX_HOLD_MS, MAX_MOVE_MS, MAX_RESERVE_MIN, MAX_SEQ_MS, MAX_SEQ_STEPS, MAX_TEXT,
  STOPPED_TEXT, ZOOM_MAX, computerInstructions, reserveStopText,
} from "./computer-defs.mjs";
export { CTRL_ESC_TEXT, fit, humanPath, parseModifiers, relativeSteps } from "./computer-input.mjs";
export { processDriver } from "./computer-process.mjs";
export { WAYLAND_TEXT, cursorArrowArgs, graphicalEnv, linuxDriver, xKey } from "./computer-linux.mjs";
export { MAC_ACCESS_TEXT, MAC_EVENTS_JXA, MAC_KEYCODES, MAC_SCREEN_TEXT, macDriver, macKeys } from "./computer-mac.mjs";
export { ownerGuard } from "./computer-guard.mjs";
export { agentDisplayName, overlayProcess, uiTexts } from "./computer-ui.mjs";
export { ownerIdleReader, platformDriver } from "./computer-platform.mjs";
export { PLACE_TOLERANCE_PX, focusMoved, focusPlan, inputBlocked, inputBlockedText, raiseFailedText, windowLabel } from "./computer-uipi.mjs";

/**
 * Управление компьютером одной сессии. call(tool, args) → { text, image?: Buffer(PNG) }.
 * driver — { call(op), close() }; wait(ms) и dir — для проверок.
 */
export function createComputer({ driver = platformDriver(), lease = null, env = process.env, ownerIdle = ownerIdleReader({ driver, env }), ownerAt = () => null, onStopped = () => {}, keepMs = KEEP_MS, retryMs = 1000, dir = null, wait = (ms) => new Promise((r) => setTimeout(r, ms)), rand = Math.random, now = Date.now, warn = warnDefault } = {}) {
  const tr = () => translator(env.AGENT_CONSOLE_LANG || (() => { try { return readLanguage(env); } catch { return null; } })() || FALLBACK);
  // ownerAt() — когда владелец последний раз писал этому агенту (мс): после Ctrl+Esc пропускает
  // только того, кому он написал позже (аренда «владелец», console-core/computer-lease.mjs).
  const ownerMessageAt = () => { try { const at = ownerAt(); return Number.isFinite(at) ? at : null; } catch { return null; } };

  // Общее модулей сессии: каждый берёт из него то, что ему нужно.
  const session = { driver, lease, wait, rand, now, warn, tr, ownerMessageAt };
  session.held = createHeld(session);
  const focus = session.focus = createFocus(session);
  const shots = session.shots = createShots(session, { dir });
  const run = createActions(session);
  const stop = session.stop = createStop({ lease, retryMs, warn, onStopped, onTaken: () => { focus.forget(); reserve.end(); } });
  const reserve = createReserve(session, { keepMs });

  lease?.useIdleReader(ownerIdle);
  // Пока аренда моя (и весь резерв) — помощника от простоя не закрывать.
  driver.keepWhile?.(() => lease?.mine?.() === true);
  driver.onEvent?.((event) => { if (event?.event === "STOPPED") stop.take().catch(() => { /* о своих сбоях take пишет сам */ }); });

  async function done(args) {
    reserve.end();
    // Компьютер у другого агента — его ввод не трогать: отпускать здесь нечего.
    if (!stop.active && lease?.other()) return { text: tr()("computer.lease.not_mine") };
    let result = null;
    try { result = await run("computer_done", args); } finally {
      // Владелец нажал Ctrl+Esc до «закончил» — компьютер его, а не следующего в очереди.
      if (stop.active || result?.stopped) await stop.take(); else lease?.release("done");
    }
    return { text: result.text };
  }

  return {
    async call(tool, args = {}) {
      // Аренда компьютера: кто держит — тот и работает (console-core/computer-lease.mjs).
      await lease?.checkOwner().catch(() => false);
      if (tool === "computer_status") return { text: lease ? lease.status() : tr()("computer.lease.off") };
      if (tool === "computer_wait") return { text: lease ? lease.wait() : tr()("computer.lease.off") };
      if (tool === "computer_reserve") return reserve.start(args);
      if (tool === "computer_done") return done(args);
      // Остановлен владельцем и не снято его новым сообщением (resume) — не действовать.
      if (stop.active) throw Object.assign(new Error(STOPPED_TEXT), { stopped: true });
      lease?.acquire({ ownerAt: ownerMessageAt(), ...(tool === "computer_screenshot" ? { task: args.task } : {}) });
      try {
        return await run(tool, args);
      } catch (error) {
        // Владелец забрал управление — компьютер его, а не следующего агента: аренда «владелец».
        if (error.stopped) await stop.take();
        throw error;
      }
    },
    /**
     * Владелец снова попросил: снять остановку, ввод до этой минуты перехватом не считать.
     * after — когда пришло сообщение владельца, ради которого снимается остановка (мс;
     * computer-stop.mjs, resumeAllowed). → снята ли.
     */
    async resume({ after = null } = {}) {
      if (!stop.lift(after)) return false;
      await driver.call({ op: "resume" });
      return true;
    },
    close() {
      reserve.end();
      stop.close();
      lease?.close();
      driver.close();
      shots.close();
    },
  };
}
