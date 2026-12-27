// Подготовка Claude для агентов. Установка панели — это установлено всё (владелец, 27.12.2026):
// Claude Code и плагин Telegram ставятся сами — установщиком Windows в конце установки и панелью
// при запуске, если их нет (prepareClaude, `--prepare`). Кнопка «Подключить» (accounts.mjs) —
// то же и вход; человек видит одно окно. Что уже есть, не трогается.
//
//   node console-core/claude-setup.mjs [--prepare]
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

import { isMain } from "./platform/is-main.mjs";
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

const defaultRun = (program, args, options = {}) => spawnSync(program, args, { stdio: "inherit", cwd: homedir(), ...options }).status ?? 1;

/**
 * Поставить Claude Code и плагин Telegram, если их нет, — без входа. true — всё стоит.
 * run(программа, аргументы) → код выхода.
 */
export function prepareClaude({
  platform = process.platform, log = console.log, t = panelTranslator(), installed = pluginInstalled, exists = existsSync, run = defaultRun,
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
  return true;
}

/** Что делает кнопка «Подключить»: prepareClaude и вход. Возвращает true, если всё готово. */
export function setupClaude({
  platform = process.platform, log = console.log, t = panelTranslator(), installed = pluginInstalled, exists = existsSync, run = defaultRun,
} = {}) {
  if (!prepareClaude({ platform, log, t, installed, exists, run })) return false;
  const quiet = { stdio: "ignore" };
  const claude = () => claudeProgram({ platform, home: homedir(), exists });
  if (run(claude(), ["auth", "status"], quiet) !== 0 && run(claude(), ["auth", "login"]) !== 0) {
    log(t("claude.setup.login_failed"));
    return false;
  }
  log(t("claude.setup.done"));
  return true;
}

if (isMain(import.meta.url)) {
  process.exitCode = (process.argv.includes("--prepare") ? prepareClaude() : setupClaude()) ? 0 : 1;
}
