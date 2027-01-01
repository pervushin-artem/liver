// Самое начало программы Liver: до её модулей. Прошлое обновление оборвалось (console-core/
// update-journal.mjs) — файлы программы могут быть от двух версий, и main.mjs может не загрузиться.
// Поэтому здесь только Node и Electron, ни одного своего модуля. Восстановление ведёт отдельный процесс
// из своей копии кода (console-core/update-recover.mjs): на Windows открытая программа держит файлы,
// которые надо вернуть, — она выходит, а он открывает её снова.

import { app, dialog } from "electron";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const update = (name) => join(root, ".liver-update", name);

function startWith(program, env = {}) {
  const args = [update("resume.mjs"), "--wait-pid", String(process.pid), "--open", ...process.argv.slice(2)];
  return new Promise((done) => {
    const child = spawn(program, args, { cwd: homedir(), detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env, ...env } });
    child.once("error", () => done(false));
    child.once("spawn", () => { child.unref(); done(true); });
  });
}

/** Отдать восстановление; true — отдано, эта копия выходит. */
async function handOver() {
  // Вернулись оттуда же — второй раз не пробуем: причину неудачи покажет сама программа.
  if (process.argv.includes("--liver-update-resumed") || !existsSync(update("update.json")) || !existsSync(update("resume.mjs"))) return false;
  let node = null;
  try { node = JSON.parse(readFileSync(update("update.json"), "utf8")).node; } catch { /* найдётся другой Node */ }
  const own = ["node.exe", join("bin", "node")].map((file) => join(root, "runtime", "node", file)).find((file) => existsSync(file));
  for (const program of [node, own, "node"]) if (program && await startWith(program)) return true;
  return startWith(process.execPath, { ELECTRON_RUN_AS_NODE: "1" });
}

if (await handOver()) app.exit(0);
else {
  try { await import("./main.mjs"); } catch (error) {
    let reason = String(error?.stack ?? error);
    try { reason = `${readFileSync(update("failed.txt"), "utf8")}\n${reason}`; } catch { /* обновление ни при чём */ }
    dialog.showErrorBox("Liver", reason);
    app.exit(1);
  }
}
