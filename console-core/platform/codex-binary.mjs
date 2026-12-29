// Codex, с которым проверен мост: ровно той версии, что в package-lock.json.
//
// npm ставит пакет @openai/codex-<система>-<процессор> с программой внутри. Таблица —
// как в лаунчере самого Codex (@openai/codex/bin/codex.js). Искать `codex` в PATH
// нельзя: там может быть другая версия — с другим протоколом и другой песочницей, а
// изоляция проектов проверена на этой. Нет программы — ошибка запуска, а не замена.
// Своя программа — только явно, через CODEX_CLI_PATH.

import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Программа ставится npm в каталог моста Codex (codex-bridge/node_modules).
const BRIDGE_DIR = fileURLToPath(new URL("../../codex-bridge/", import.meta.url));

const TARGETS = {
  "linux-x64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
  "win32-x64": "x86_64-pc-windows-msvc",
  "win32-arm64": "aarch64-pc-windows-msvc",
};

export function bundledCodexPath({
  platform = process.platform, arch = process.arch, bridgeDir = BRIDGE_DIR,
} = {}) {
  const target = TARGETS[`${platform}-${arch}`];
  if (!target) throw new Error(`Codex не выпускается для ${platform}-${arch}`);
  return join(bridgeDir, "node_modules", "@openai", `codex-${platform}-${arch}`, "vendor", target, "bin",
    platform === "win32" ? "codex.exe" : "codex");
}

/**
 * Codex на этой системе запускает команды в песочнице Windows (windows.sandbox: unelevated или
 * elevated, группа CodexSandboxUsers): Windows. На Linux и macOS — песочница системы
 * (Landlock, Seatbelt) без этих настроек.
 */
export function codexUsesWindowsSandbox(platform = process.platform) {
  return platform === "win32";
}
