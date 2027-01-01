// Управление компьютером: драйвер этой системы и простой владельца (computer.mjs — сессия
// управления; драйверы — computer-process.mjs и computer-win.ps1, computer-linux.mjs, computer-mac.mjs).
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs"; // и не искать программы в текущей папке
import { computerDriverKind } from "../console-core/platform/computer.mjs";
import { processDriver, run } from "./computer-process.mjs";
import { graphicalEnv, linuxDriver } from "./computer-linux.mjs";
import { macDriver } from "./computer-mac.mjs";
import { ownerGuard } from "./computer-guard.mjs";
import { overlayProcess, uiTexts } from "./computer-ui.mjs";

const here = dirname(fileURLToPath(import.meta.url));

const NOTICE_TITLE = "Liver";

export function platformDriver({ platform = process.platform, env = process.env, command, exec = run, overlay, restMs } = {}) {
  if (command) return processDriver(command, { env, restMs });
  const kind = computerDriverKind(platform);
  if (kind === "computer-win") {
    const ps = windowsProgram("powershell.exe", { platform, env });
    return processDriver([ps, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(here, "computer-win.ps1")], { env: windowsPowerShellEnv({ ...env, LIVER_COMPUTER_UI: JSON.stringify(uiTexts(env)) }), foreground: true, restMs });
  }
  const notice = uiTexts(env).notice;
  if (kind === "cliclick") {
    return ownerGuard(macDriver({ exec }), { overlay: overlay === undefined ? overlayProcess({ env, restMs }) : overlay, notify: () => exec("osascript", ["-e", `display notification ${JSON.stringify(notice)} with title ${JSON.stringify(NOTICE_TITLE)}`]) });
  }
  const session = graphicalEnv(env);
  const inSession = session === env ? exec : (bin, args, opts = {}) => exec(bin, args, { ...opts, env: session });
  return ownerGuard(linuxDriver({ env: session, exec: inSession }), { overlay: overlay === undefined ? overlayProcess({ env: session, restMs }) : overlay, notify: () => inSession("notify-send", ["-u", "critical", "-t", "8000", NOTICE_TITLE, notice]) });
}

/**
 * Сколько миллисекунд владелец не трогал мышь и клавиатуру: async () => мс | null (не узнать).
 * Нужно аренде компьютера: после Ctrl+Esc он «владелец», пока 5 минут не простоит
 * (console-core/computer-lease.mjs). Windows — GetLastInputInfo через помощник computer-win.ps1
 * (команда idle, ничего не нажимает); macOS — HIDIdleTime из ioreg (наносекунды); Linux (X11) —
 * xprintidle, нет его — xssstate -i; ни того, ни другого — null.
 */
export function ownerIdleReader({ platform = process.platform, env = process.env, exec = run, driver = null, session = () => graphicalEnv(env) } = {}) {
  // Только число: пустой ответ — «не узнать», а не «владелец только что трогал мышь».
  const number = (text) => { const t = String(text ?? "").trim(); return /^\d+$/.test(t) ? Number(t) : null; };
  const kind = computerDriverKind(platform);
  if (kind === "computer-win") {
    return async () => {
      if (!driver) return null;
      try { const r = await driver.call({ op: "idle" }); return Number.isFinite(r?.idleMs) && r.idleMs >= 0 ? r.idleMs : null; } catch { return null; }
    };
  }
  if (kind === "cliclick") {
    return async () => {
      try {
        const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(await exec("ioreg", ["-c", "IOHIDSystem"]));
        return m ? Math.round(Number(m[1]) / 1e6) : null;
      } catch { return null; }
    };
  }
  return async () => {
    let opts = {};
    try { const g = session(); if (g !== env) opts = { env: g }; } catch { /* без systemctl — своё окружение */ }
    for (const [bin, args] of [["xprintidle", []], ["xssstate", ["-i"]]]) {
      try { const n = number(await exec(bin, args, opts)); if (n !== null) return n; } catch { /* нет программы — следующая */ }
    }
    return null;
  };
}
