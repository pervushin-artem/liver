// Подготовка панели на Linux и macOS: проверяет машину и ставит библиотеки моста Codex.
//   node install/setup.mjs           проверить и установить
//   node install/setup.mjs --check   только проверить, ничего не меняя
//
// Программы в систему не ставит, панель не запускает, автозапуск не включает.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { bundledCodexPath } from "../console-core/platform/codex-binary.mjs";
import { panelTranslator, readHeadless } from "../console-core/i18n.mjs";
import { claudeProgram } from "../console-core/platform/programs.mjs";
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке
import { computerDriverKind } from "../console-core/platform/computer.mjs";
import { tmuxConsoles } from "../console-core/platform/consoles.mjs";
import { systemKind } from "../console-core/platform/system.mjs";

const MIN_NODE = 22;
const BRIDGE_DIR = fileURLToPath(new URL("../codex-bridge/", import.meta.url));
const exec = promisify(execFile);
const runProgram = async (program, args, options = {}) => (await exec(program, args, { windowsHide: true, encoding: "utf8", timeout: 30_000, ...options })).stdout.trim();

/**
 * Что с машиной: [{ level: "ok" | "warn" | "error", text }]. Ошибка — без этого панель не
 * работает. install — поставить библиотеки; при других ошибках не ставится ничего.
 */
export async function checkMachine({
  platform = process.platform, nodeVersion = process.versions.node, uid = process.getuid?.(), home = homedir(),
  install = false, run = runProgram, exists = existsSync, codexPath = bundledCodexPath, t = panelTranslator(), headless = readHeadless(),
} = {}) {
  // Проверка для Linux и macOS (консоли в tmux); Windows ставит install/install.ps1.
  if (!tmuxConsoles(platform) || !systemKind(platform)) {
    return [{ level: "error", text: t("install.setup.windows_only") }];
  }
  const results = [];
  const add = (level, text) => results.push({ level, text });
  const version = async (program, args = ["--version"]) => {
    try { return (await run(program, args)).split("\n")[0]; } catch { return null; }
  };

  if (uid === 0) add("error", t("install.setup.root"));
  if (Number.parseInt(nodeVersion, 10) >= MIN_NODE) add("ok", t("install.setup.node_ok", { version: nodeVersion }));
  else add("error", t("install.setup.node_old", { version: nodeVersion, min: MIN_NODE }));
  const git = await version("git");
  if (git) add("ok", git);
  else add("error", t("install.setup.no_git"));
  if (exists("/bin/ps")) add("ok", t("install.setup.ps_ok"));
  else add("error", t("install.setup.no_ps"));
  const claude = await version(claudeProgram({ platform, home, exists }));
  if (claude) add("ok", t("install.setup.claude_ok", { version: claude }));
  else add("warn", t("install.setup.no_claude"));
  const tmux = await version("tmux", ["-V"]);
  if (tmux) add("ok", tmux);
  else add("warn", t("install.setup.no_tmux"));
  // Управление компьютером: без этих программ агент не увидит экран и не двинет мышь. На сервере экрана нет.
  const computer = headless ? [] : computerDriverKind(platform) === "cliclick" ? [["cliclick", ["-V"], "brew install cliclick"]]
    : [["xdotool", ["version"], "apt install xdotool"], ["import", ["-version"], "apt install imagemagick"], ["notify-send", ["--version"], "apt install libnotify-bin"]];
  const missing = [];
  for (const [program, args, hint] of computer) if (!(await version(program, args))) missing.push(`${program} (${hint})`);
  if (missing.length) add("warn", t("install.setup.computer_missing", { list: missing.join(", ") }));
  else if (headless) add("ok", t("install.setup.headless"));
  else add("ok", t("install.setup.computer_ok"));

  if (install && !results.some((r) => r.level === "error")) {
    try {
      await run("npm", ["ci", "--no-audit", "--no-fund"], { cwd: BRIDGE_DIR, timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 });
      add("ok", t("install.setup.bridge_ok"));
    } catch (error) {
      add("error", t("install.setup.bridge_failed", { reason: String(error.stderr || error.message).trim().split("\n").slice(-3).join(" ") }));
    }
  }
  // Проверяется запуском: файл мог не докачаться или быть не для этого процессора.
  let program = "";
  try { program = codexPath(); } catch (error) { add("error", error.message); }
  if (program) {
    const codex = await version(program);
    if (codex) add("ok", t("install.setup.codex_ok", { version: codex }));
    else if (exists(program)) add("error", t("install.setup.codex_broken"));
    else add(install ? "error" : "warn", t("install.setup.codex_missing"));
  }
  return results;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const t = panelTranslator();
  const mark = (level) => `  ${t(`install.setup.mark.${level}`).padEnd(7)} `;
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--check")) {
    console.error(t("install.setup.usage"));
    process.exitCode = 2;
  } else {
    const results = await checkMachine({ install: !args.includes("--check"), t });
    for (const { level, text } of results) console.log(mark(level) + text);
    if (results.some((r) => r.level === "error")) {
      console.log(`\n${t("install.setup.fix_errors")}`);
      process.exitCode = 1;
    } else {
      console.log(`\n${t("install.setup.no_errors")}`);
      console.log(t("install.setup.test_bot_only"));
      console.log(t("install.setup.install_app"));
      console.log(t("install.setup.open_panel"));
      console.log(t("install.setup.autostart"));
    }
  }
}
