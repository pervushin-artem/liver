// Метка «окно открыто» своей оболочки — open.json в профиле окна. Ставит и снимает её сама программа окна
// (shell/src/mark.rs); что значит оставшаяся — window-runs.mjs. Отдельно от него: закрытию программы
// (install/install-desktop.mjs) доставка окна ни к чему.

import { rmSync } from "node:fs";
import { join } from "node:path";

import { readJsonOrDefault } from "./fsutil.mjs";
import { shellProfileDir } from "./platform/desktop.mjs";

export const windowMarkFile = (profile) => join(profile, "open.json");

/** Liver сам закрыл эти процессы: их метка — не падение. */
export function forgetWindowRun(pids, { profile = shellProfileDir() } = {}) {
  const file = windowMarkFile(profile);
  if (pids.includes(readJsonOrDefault(file)?.pid)) rmSync(file, { force: true });
}
