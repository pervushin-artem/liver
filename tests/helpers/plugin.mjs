// Telegram-плагин и bun для тестов правок панели (console-core/plugin-reply-patch.mjs) — одна
// находка на все тесты, а не копия в каждом файле (копии расходились).
//
// PLUGIN_SERVER_TS — проверить заданную копию server.ts, например свежую из репозитория плагина
// (задание plugin в .github/workflows/checks.yml). Копия задана явно — тест не пропускается:
// нет bun или файла — он падает, а не молча зеленеет.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { pluginServerFiles } from "../../console-core/plugin-reply-patch.mjs";

/** Копия задана явно (CI): пропусков нет. */
export const PLUGIN_FORCED = Boolean(process.env.PLUGIN_SERVER_TS);

/** server.ts плагина: заданный PLUGIN_SERVER_TS или установленный у этого пользователя; нет — null. */
export const PLUGIN_SERVER = process.env.PLUGIN_SERVER_TS || pluginServerFiles(homedir())[0] || null;

/** bun: из PATH или из ~/.bun/bin; нет — null. */
export const BUN = (() => {
  for (const candidate of ["bun", join(homedir(), ".bun", "bin", "bun.exe"), join(homedir(), ".bun", "bin", "bun")]) {
    try { execFileSync(candidate, ["--version"], { stdio: "ignore", windowsHide: true }); return candidate; } catch { /* дальше */ }
  }
  return null;
})();

/** Причина пропуска для node:test или false. bun: true — тесту нужен и bun. */
export function pluginSkip({ bun = false } = {}) {
  if (PLUGIN_FORCED) return false;
  if (!PLUGIN_SERVER || !existsSync(PLUGIN_SERVER)) return "плагин не установлен";
  if (bun && !BUN) return "нет bun";
  return false;
}

/** Причина пропуска теста, которому нужен только bun (без server.ts), или false. */
export const bunSkip = () => (BUN || PLUGIN_FORCED ? false : "нет bun");
