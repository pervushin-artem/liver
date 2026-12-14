// Подготовка Claude для агентов: то, что открывает кнопка «Подключить» (accounts.mjs).
// Человек видит одно окно: ставится Claude Code, если его нет, плагин Telegram, если его
// нет, и открывается вход. Что уже есть, не трогается.
//
//   node console-core/claude-setup.mjs
//
// Claude Code ставит его собственный официальный установщик: раздавать его вместе с Liver
// нельзя. Плагин — официальный, из каталога Anthropic; ему нужна программа bun.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { panelTranslator } from "./i18n.mjs";
import { windowsProgram } from "./platform/exec-search.mjs";
import { claudeProgram } from "./platform/programs.mjs";

const PLUGIN = "telegram@claude-plugins-official";
const MARKETPLACE = "anthropics/claude-plugins-official";

/** Стоит ли плагин Telegram — по списку самого Claude Code. */
export function pluginInstalled({ env = process.env, home = homedir() } = {}) {
  const file = join(env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude"), "plugins", "installed_plugins.json");
  try { return Object.hasOwn(JSON.parse(readFileSync(file, "utf8")).plugins ?? {}, PLUGIN); } catch { return false; }
}

/** Официальная команда установки Claude Code (code.claude.com/docs). */
export function claudeInstaller(platform = process.platform) {
  return platform === "win32"
    ? [windowsProgram("powershell.exe", { platform }), ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "$ErrorActionPreference='Stop'; irm https://claude.ai/install.ps1 | iex"]]
    : ["/bin/bash", ["-c", "set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash"]];
}

/** Что сделать. run(программа, аргументы) → код выхода. Возвращает true, если всё готово. */
export function setupClaude({
  platform = process.platform, log = console.log, t = panelTranslator(), installed = pluginInstalled, exists = existsSync,
  run = (program, args, options = {}) => spawnSync(program, args, { stdio: "inherit", cwd: homedir(), ...options }).status ?? 1,
} = {}) {
  const quiet = { stdio: "ignore" };
  const claude = () => claudeProgram({ platform, home: homedir(), exists });
  const works = () => run(claude(), ["--version"], quiet) === 0;
  if (!works()) {
    log(t("claude.setup.installing"));
    // Liver открыли из PowerShell 7: его папки модулей ломают Windows PowerShell 5.1.
    const { PSModulePath: _drop, ...env } = process.env;
    run(...claudeInstaller(platform), { env });
    if (!works()) { log(t("claude.setup.install_failed")); return false; }
  }
  if (!installed()) {
    log(t("claude.setup.plugin"));
    run(claude(), ["plugin", "marketplace", "add", MARKETPLACE]);
    run(claude(), ["plugin", "install", PLUGIN]);
    if (!installed()) { log(t("claude.setup.plugin_failed")); return false; }
  }
  if (run("bun", ["--version"], quiet) !== 0) log(t("claude.setup.no_bun"));
  if (run(claude(), ["auth", "status"], quiet) !== 0 && run(claude(), ["auth", "login"]) !== 0) {
    log(t("claude.setup.login_failed"));
    return false;
  }
  log(t("claude.setup.done"));
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = setupClaude() ? 0 : 1;
}
