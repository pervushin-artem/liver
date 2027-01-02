// Самое начало программы Liver: до её модулей. Прошлое обновление оборвалось — файлы программы могут
// быть от двух версий, и main.mjs может не загрузиться (console-core/update-gate.mjs). Восстановление
// ведёт отдельный процесс из своей копии кода (console-core/update-recover.mjs): на Windows открытая
// программа держит файлы, которые надо вернуть, — она выходит, а он открывает её снова.

import { app, dialog } from "electron";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { RESUMED_ARG, nodePrograms, pendingUpdate, resumeEnv } from "../console-core/update-gate.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** true — восстановление загрузилось и откроет программу само; false — этим Node не вышло. */
function startWith(program, resume) {
  const args = [resume, "--wait-pid", String(process.pid), "--open", ...process.argv.slice(2)];
  return new Promise((done) => {
    const child = spawn(program, args, { cwd: homedir(), detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true, env: resumeEnv() });
    child.once("error", () => done(false));
    child.once("exit", () => done(false));
    child.once("message", () => { child.unref(); done(true); });
  });
}

/** Отдать восстановление; true — отдано, эта копия выходит. Вернулись оттуда же — второй раз не пробуем. */
async function handOver() {
  if (process.argv.includes(RESUMED_ARG) || !pendingUpdate(root)) return false;
  for (const program of [...nodePrograms(root), process.execPath]) {
    const resume = pendingUpdate(root);   // вернул кто-то другой, пока пробовали, — открываться самим
    if (!resume) return false;
    if (await startWith(program, resume)) return true;
  }
  return false;
}

if (await handOver()) app.exit(0);
else {
  try {
    const { settleRights } = await import("./rights.mjs");
    if (await settleRights({ args: process.argv.slice(2) })) app.exit(0);
    else await import("./main.mjs");
  } catch (error) {
    let reason = String(error?.stack ?? error);
    try { reason = `${readFileSync(join(root, ".liver-update", "failed.txt"), "utf8")}\n${reason}`; } catch { /* обновление ни при чём */ }
    dialog.showErrorBox("Liver", reason);
    app.exit(1);
  }
}
