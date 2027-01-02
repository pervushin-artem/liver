// Права администратора для Liver на Windows (console-core/elevation.mjs) из командной строки:
// установщик (install/package/windows.iss, install/install.ps1 -Autostart) и ведущий.
//   node install/elevation.mjs on            задачи с наивысшими правами (одно окно UAC) и выключатель
//   node install/elevation.mjs off           задачи без них и выключатель
//   node install/elevation.mjs status        что сейчас
//   node install/elevation.mjs autostart on|off   задача входа в Windows (с правами по выключателю)
//   node install/elevation.mjs remove        убрать задачи этой папки (удаление Liver)
// Сам Liver не перезапускает: права появятся у следующего запуска (или «Настройки» → кнопка).
// Код выхода: 0 — сделано; 1 — не вышло (причина в stderr); 2 — неверная команда; 3 — не Windows.

import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { elevationFacts, elevationState, removeTasks, setAutostartTask, setElevation } from "../console-core/elevation.mjs";
import { panelTranslator } from "../console-core/i18n.mjs";
import { isMain } from "../console-core/platform/is-main.mjs";
import { electronBinary } from "./install-desktop.mjs";

const APP_DIR = join(fileURLToPath(new URL("..", import.meta.url)), "desktop");

/** Одна команда; вывод — через log и fail. → код выхода. */
export async function runElevationCommand(argv, { appDir = APP_DIR, env = process.env, platform = process.platform, t = panelTranslator(env), log = console.log, fail = console.error, ops = { elevationFacts, setElevation, setAutostartTask, removeTasks } } = {}) {
  const [command, value] = argv;
  const describe = (kind) => t(`server.elevation.task_${kind}`);
  const options = { appDir, program: electronBinary(appDir, platform), env, platform, describe };
  const facts = ops.elevationFacts({ appDir, env, platform });
  if (!facts.supported) { fail(t("server.elevation.unsupported")); return 3; }
  const report = (result, done) => {
    if (result.ok) { log(done); return 0; }
    fail(t(`server.elevation.${result.reason ?? "failed"}`, { code: result.code ?? "", detail: result.detail ?? "" }));
    return 1;
  };
  if (command === "status") { log(t("install.elevation.status", { state: elevationState(facts) })); return 0; }
  if (command === "on") {
    if (!facts.token?.elevated) log(t("install.elevation.asking"));
    return report(await ops.setElevation(true, options), t("install.elevation.on"));
  }
  if (command === "off") return report(await ops.setElevation(false, options), t("install.elevation.off"));
  if (command === "autostart" && (value === "on" || value === "off")) {
    return report(await ops.setAutostartTask(value === "on", options), t(value === "on" ? "install.elevation.autostart_on" : "install.elevation.autostart_off"));
  }
  if (command === "remove") return report(await ops.removeTasks(options), t("install.elevation.removed"));
  fail(t("install.elevation.usage"));
  return 2;
}

if (isMain(import.meta.url)) {
  try { process.exitCode = await runElevationCommand(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
