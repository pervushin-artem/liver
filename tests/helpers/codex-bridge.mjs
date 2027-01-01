// Мост Codex целиком для тестов: настоящий codex-bridge/bridge.mjs отдельным процессом, поддельный
// Telegram (fixtures/fake-bot-api.mjs) и поддельный app-server (fixtures/fake-codex-app-server.mjs).
// Папки теста — s: { root, home, stateDir, work, accessFile, log }; что у теста своё (движок, режим
// чатов, сроки) — routing и env.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { retryTransient } from "../../console-core/fsutil.mjs";
import { cleanAll, removeTestDir, stopAndWait } from "./cleanup.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const BRIDGE = join(ROOT, "codex-bridge", "bridge.mjs");
const fixture = (name) => pathToFileURL(join(ROOT, "tests", "fixtures", name)).href;
const TOKEN = "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

/** Последняя строка запуска моста (printBanner): к ней он уже следит за stop.request. */
const LISTENING = "Ожидаю сообщения.";
const gone = (child) => child.exitCode !== null || child.signalCode !== null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Дождаться fn() (вернёт её ответ); не дождались — ошибка с what (строка или функция). */
export async function until(fn, { timeoutMs = 30_000, what = "условие" } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(`не дождались: ${typeof what === "function" ? what() : what}`);
    await sleep(50);
  }
}

/**
 * Запустить мост. stop() — остановка, как у панели: stop.request, мост сам закрывает app-server и
 * выходит; не вышел — провал теста. Поднимающийся мост просьбу снимает как оставшуюся от прежнего
 * запуска, поэтому её дают слушающему. Запущенное здесь останавливает closeBridges(s). preload — ещё предзагрузки (имена файлов tests/fixtures).
 */
export function startBridge(s, bot, script, { engine = "codex", routing = {}, env = {}, preload = [] } = {}) {
  const started = (s.started ??= { bridges: [], bots: new Set() });
  started.bots.add(bot);
  const scriptFile = join(s.root, "script.json");
  writeFileSync(scriptFile, JSON.stringify(script));
  const imports = ["telegram-redirect.mjs", "codex-redirect.mjs", ...preload].flatMap((name) => ["--import", fixture(name)]);
  const child = spawn(process.execPath, [...imports, BRIDGE], {
    cwd: s.work, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    env: {
      ...process.env, USERPROFILE: s.root, HOME: s.root, AGENT_CONSOLE_HOME: s.home,
      TELEGRAM_BOT_TOKEN: TOKEN, FAKE_TELEGRAM_URL: bot.url, CODEX_CLI_PATH: "fake-codex", FAKE_CODEX_SCRIPT: scriptFile, FAKE_CODEX_LOG: s.log,
      CODEX_TELEGRAM_ENGINE: engine, CODEX_TELEGRAM_STATE_DIR: s.stateDir, CODEX_TELEGRAM_WORKSPACE: s.work,
      CODEX_TELEGRAM_ACCESS_FILE: s.accessFile, CODEX_TELEGRAM_AGENT_NAME: "Помощник", CODEX_AGENT_OWNER: "cx", AGENT_CONSOLE_AGENT_ID: "cx",
      CODEX_TELEGRAM_CHAT_ROUTING: JSON.stringify(routing), ...env,
    },
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (d) => { output += d; });
  const bridge = {
    child, output: () => output,
    listening: () => output.includes(LISTENING),
    stop: async () => {
      await until(() => bridge.listening() || gone(child), { what: "мост слушает" }).catch(() => {});   // не поднялся — скажет stopAndWait
      return stopAndWait(child, () => writeFileSync(join(s.stateDir, "stop.request"), "interrupt"), { what: () => `мост по stop.request\n${output}` });
    },
  };
  started.bridges.push(bridge);
  return bridge;
}

/**
 * Уборка теста с мостом: мосты, поддельный Telegram, папка теста — в этом порядке (app-server держит
 * рабочую папку своей текущей) и каждое, даже если мост не остановился сам.
 */
export function closeBridges(s) {
  const { bridges = [], bots = [] } = s.started ?? {};
  return cleanAll([...bridges.map((bridge) => bridge.stop), ...[...bots].map((bot) => () => bot.close()), () => removeTestDir(s.root)]);
}

/** Дождаться, пока мост поднимется и слушает (сообщения и stop.request); вышел раньше — ошибка с его выводом. */
export async function bridgeUp(bridge) {
  await until(() => {
    if (gone(bridge.child)) throw new Error(`мост вышел, не поднявшись\n${bridge.output()}`);
    return bridge.listening();
  }, { what: () => `мост поднялся\n${bridge.output()}` });
}

/** JSON, который живой мост в это время переписывает: занятость Windows пережидается, остальное — ошибка. */
export const readLive = (path) => JSON.parse(retryTransient(() => readFileSync(path, "utf8"), { attempts: 20, stepMs: 10 }));

/** Журнал поддельного app-server: запросы моста, ответы инструментов, начало и конец ходов; недописанная строка — в следующий раз. */
export const readLog = (s) => (existsSync(s.log) ? readFileSync(s.log, "utf8").split("\n").slice(0, -1).map((l) => JSON.parse(l)) : []);
export const requests = (s, method) => readLog(s).filter((e) => e.request === method).map((e) => e.params);
export const turnText = (params) => params.input.filter((i) => i.type === "text").map((i) => i.text).join("\n");
/** Тексты, которые мост отправил в чат. */
export const textsTo = (bot, chat) => bot.sent("sendMessage").filter((b) => String(b.chat_id) === String(chat)).map((b) => String(b.text ?? ""));
