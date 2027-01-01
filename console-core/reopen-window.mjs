// Открыть Liver заново отдельным процессом (web-panel/reopen-window.mjs): он дождётся выхода нынешнего окна. Зовут
// «Настройки» → «Окно Liver» (web-panel/server-window.mjs) и своя оболочка, которой окно не показать (shell/answers.mjs).

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import "./platform/exec-search.mjs"; // не искать программы в текущей папке
import { nodeChildEnv } from "./platform/programs.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "web-panel", "reopen-window.mjs");

/** hidden — значком, без окна на экране; previous — прежним окном, что бы ни было выбрано: новое только что не смогло. Запустился — нынешнему окну можно закрываться. */
export function reopenLiver(env, { hidden = false, previous = false } = {}) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [SCRIPT, ...(hidden ? ["--hidden"] : []), ...(previous ? ["--previous"] : [])], { detached: true, stdio: "ignore", windowsHide: true, env: nodeChildEnv(env) });
    child.once("error", fail).once("spawn", () => { child.unref(); done(); });
  });
}
