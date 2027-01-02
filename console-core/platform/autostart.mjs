// Автозапуск панели при входе в систему: Linux — служба пользователя systemd, macOS —
// LaunchAgent. На Windows автозапуск — ярлык (install/install.ps1).
//
// Включается только командой человека: node install/autostart.mjs on | off | status.
// Запускается web-panel/open.mjs --no-browser: он поднимает веб-панель и службу агентов
// отдельными процессами и выходит, поэтому система не должна снимать их вместе с ним
// (KillMode=process, AbandonProcessGroup).
//
// Сервер без экрана (readHeadless): файл и имя службы те же — двух запускающих не бывает, — а держит панель
// web-panel/serve.mjs, пока служба работает: остановка, перезапуск и журнал — средствами systemd. Служба —
// пользователя, а не системная: агенты и так работают от него, и root в их запуске не участвует.

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { writeFileAtomic } from "../fsutil.mjs";
import { readHeadless } from "../i18n.mjs";
import "./exec-search.mjs"; // не искать программы в текущей папке

const run = promisify(execFile);
const OPEN_SCRIPT = fileURLToPath(new URL("../../web-panel/open.mjs", import.meta.url));
const SERVE_SCRIPT = fileURLToPath(new URL("../../web-panel/serve.mjs", import.meta.url));
/** Остановка ждёт, пока агенты сохранят историю (web-panel/server-lifecycle.mjs — до трёх минут). */
const SERVE_STOP_S = 200;
// По этой строке узнаётся свой файл: чужой с тем же именем не трогаем.
const MARK = "Создано панелью агентов: install/autostart.mjs";
export const UNIT = "liver-panel.service";

/**
 * Нужно ли включить «linger» (loginctl enable-linger), чтобы служба пользователя жила и без
 * входа в систему: systemd, Linux. LaunchAgent macOS идёт только после входа — это и нужно.
 */
export function autostartNeedsLinger(platform = process.platform) {
  return platform === "linux";
}
export const LABEL = "local.liver.panel";

// У служб при входе свой короткий PATH, и агенты не нашли бы claude и git. Только пути:
// токены и ключи в файл автозапуска не попадают.
const KEEP = ["PATH", "AGENT_CONSOLE_HOME", "AGENT_CONSOLE_CLAUDE_CHANNELS", "AGENT_CONSOLE_CODEX_CHANNELS", "AGENT_CONSOLE_SECRETARY_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];

export function autostartEnv(env) {
  return Object.fromEntries(KEEP.filter((name) => String(env[name] ?? "").trim()).map((name) => [name, String(env[name])]));
}

/** Перевод строки в пути добавил бы в файл чужую настройку. */
function plain(value) {
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error("в пути или переменной есть управляющий знак — автозапуск не создан");
  return value;
}

const unitQuote = (value) => `"${plain(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
const xml = (value) => plain(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const unitFile = (service, { command, vars }) => [
  `# ${MARK}`,
  "[Unit]",
  "Description=Liver agent panel",
  "",
  "[Service]",
  ...service,
  "KillMode=process",
  ...Object.entries(vars).map(([name, value]) => `Environment=${unitQuote(`${name}=${value}`)}`),
  `ExecStart=:${command.map(unitQuote).join(" ")}`,
  "",
  "[Install]",
  "WantedBy=default.target",
  "",
].join("\n");

/** Файл службы systemd. «:» перед командой отключает подстановку $ПЕРЕМЕННЫХ в путях. */
export const systemdUnit = ({ node, script = OPEN_SCRIPT, vars = {} }) => unitFile(["Type=oneshot", "RemainAfterExit=yes"], { command: [node, script, "--no-browser"], vars });

/**
 * Файл службы для сервера без экрана. Код 0 — панель остановил человек: снова не поднимать. Сбой самого
 * serve.mjs и нехватка памяти у одного агента остальных не трогают (KillMode=process, OOMPolicy). Без LANG
 * консоли агентов показали бы вместо русских букв прочерки.
 */
export const serverUnit = ({ node, script = SERVE_SCRIPT, vars = {} }) => unitFile([
  "Type=exec", "Restart=on-failure", "RestartSec=10", "OOMPolicy=continue", `TimeoutStopSec=${SERVE_STOP_S}`, "ExecReload=/bin/kill -HUP $MAINPID",
], { command: [node, script], vars: { LANG: "C.UTF-8", ...vars } });

/** Файл LaunchAgent. */
export function launchAgentPlist({ node, script = OPEN_SCRIPT, vars = {} }) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    `<!-- ${MARK} -->`,
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key><string>${LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...[node, script, "--no-browser"].map((value) => `    <string>${xml(value)}</string>`),
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...Object.entries(vars).map(([name, value]) => `    <key>${xml(name)}</key><string>${xml(value)}</string>`),
    "  </dict>",
    "  <key>RunAtLoad</key><true/>",
    "  <key>AbandonProcessGroup</key><true/>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function autostartFile({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (platform === "linux") {
    const config = String(env.XDG_CONFIG_HOME ?? "").startsWith("/") ? env.XDG_CONFIG_HOME : join(home, ".config");
    return join(config, "systemd", "user", UNIT);
  }
  if (platform === "darwin") return join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
  throw new Error("автозапуск этой командой — только на Linux и macOS; на Windows его включает install\\install.ps1");
}

/** "on" | "off" | "foreign" — на этом месте чужой файл. */
export function autostartStatus(options = {}) {
  const file = autostartFile(options);
  if (!existsSync(file)) return "off";
  return readFileSync(file, "utf8").includes(MARK) ? "on" : "foreign";
}

function refuseForeign(options) {
  if (autostartStatus(options) === "foreign") throw new Error(`${autostartFile(options)} создан не панелью — не меняю`);
}

const systemctl = (...args) => run("systemctl", ["--user", ...args], { windowsHide: true, timeout: 30_000 });

/** Включить. Панель сейчас не запускается — только при следующем входе в систему. */
export async function enableAutostart({ node = process.execPath, uid = process.getuid?.(), control = systemctl, ...options } = {}) {
  const { platform = process.platform, env = process.env, headless = readHeadless(env) } = options;
  const file = autostartFile(options);
  if (uid === 0) throw new Error("не запускайте от root: агенты получили бы права администратора");
  refuseForeign(options);
  const make = platform === "darwin" ? launchAgentPlist : headless ? serverUnit : systemdUnit;
  const text = make({ node, vars: autostartEnv(env) }); // до записи: негодный путь — отказ
  mkdirSync(dirname(file), { recursive: true });
  const before = existsSync(file) ? readFileSync(file, "utf8") : null;
  writeFileAtomic(file, text);
  if (platform !== "linux") return file;
  try {
    await control("daemon-reload");
    await control("enable", UNIT);
  } catch (error) {
    // Не включилось — не оставляем файл, по которому status сказал бы «включён».
    if (before === null) rmSync(file, { force: true }); else writeFileAtomic(file, before);
    throw new Error(`systemd не включил автозапуск: ${String(error.stderr || error.message).trim()}`);
  }
  return file;
}

/** Выключить. Работающие панель и агенты не останавливаются. */
export async function disableAutostart({ control = systemctl, ...options } = {}) {
  const { platform = process.platform } = options;
  const file = autostartFile(options);
  refuseForeign(options);
  if (!existsSync(file)) return file;
  if (platform === "linux") await control("disable", UNIT);
  rmSync(file, { force: true });
  if (platform === "linux") await control("daemon-reload").catch(() => {}); // файла уже нет, автозапуск выключен
  return file;
}
