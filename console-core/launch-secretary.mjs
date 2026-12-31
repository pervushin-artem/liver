// Лаунчер секретаря для Linux и macOS (docs/ПЕРЕНОС.md):
//   node console-core/launch-secretary.mjs <каталог секретаря>
// Мост работает в этом же процессе. На Windows — agents/secretary/launch.ps1.

import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { stripBom } from "./fsutil.mjs";
import { refuseOnWindows, runLauncher, waitForStop, withGuardedLaunch } from "./launcher.mjs";
import { securePrivateRoots } from "./private-dirs.mjs";
import { APPROVED_ACCESS, setApproved } from "./approved-access.mjs";

async function secretaryModule() {
  return import("../secretary-bridge/bridge.mjs");
}

/** Поднять секретаря; завершается после остановки. Параметры после env — для проверок. */
export async function launchSecretary(dir, {
  env = process.env, platform = process.platform, loadSecretary = secretaryModule, wait = waitForStop, ...guardOptions
} = {}) {
  refuseOnWindows("agents/secretary/launch.ps1", platform);
  const stateDir = resolve(dir);
  const file = join(stateDir, "secretary.json");
  if (!existsSync(file)) throw new Error(`нет настроек секретаря: ${file} (образец — secretary-bridge/secretary.example.json)`);
  securePrivateRoots(env, [stateDir]);
  const token = String(JSON.parse(stripBom(readFileSync(file, "utf8"))).token ?? "").trim();
  const { startSecretary } = await loadSecretary();
  const checks = [{ kind: "secretary", id: basename(stateDir), dir: stateDir }];
  await withGuardedLaunch({ ...guardOptions, stateDir, token, checks, env }, async ([access]) => {
    setApproved(APPROVED_ACCESS, access, env);
    // Настройки мост читает сам и только сейчас: сверка могла вернуть их к одобренным.
    const service = startSecretary(stateDir);
    // Служба сама не завершается: её падение — ошибка запуска, а не тихий выход.
    await Promise.race([service.running.then(() => { throw new Error("секретарь неожиданно остановился"); }), wait(() => service.stop())]);
  });
}

await runLauncher(import.meta.url, "каталог секретаря", launchSecretary, (dir) => ({ kind: "secretary", id: basename(resolve(dir)) }));
