// Запуск помощника перезапуска (web-panel/restart.mjs) сервером панели перед выходом и его замок.
//
// Сервер выходит, а помощник должен его пережить: дождаться выхода, поднять новый сервер и
// службу. Если помощник не запустился или умер сразу, панели не остаётся вовсе, а окно
// показывает прежнюю страницу без сервера (так было 27.12.2026 на Windows). Поэтому:
// - помощник, загрузив свои модули, пишет метку готовности (runtime/restart-ready.json с
//   одноразовым токеном), и сервер выходит, только увидев её;
// - не пришла метка — второй, ещё более отвязанный способ: на Windows — PowerShell
//   Start-Process (процесс создаёт отдельный powershell, как у супервизора,
//   console-core/supervisor.mjs), на Linux и macOS — `nohup … &` через sh (процесс отдаётся
//   init, а не серверу);
// - не пришла и тогда — ошибка: сервер не выходит и продолжает работать на прежней версии,
//   страница показывает причину;
// - запуск, засчитанный неудачным, не должен ожить позже: перед отказом — ещё одна проверка
//   метки, потом помощник завершается и по своему pid, и по pid из метки (запоздавший мог её
//   поставить). Сам помощник один за раз (замок в restart.mjs) и прежний сервер, который не
//   вышел, не трогает — значит, сервер передумал (restart.mjs).
// Ошибки запуска (spawn 'error') ловятся: без обработчика они роняли бы сам сервер.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { tryFileLock } from "../console-core/file-lock.mjs";
import { readJsonOrDefault } from "../console-core/fsutil.mjs";
import { TextError } from "../console-core/i18n.mjs";
import { consoleHome } from "../console-core/paths.mjs";
import { pidAlive } from "../console-core/platform/processes.mjs";
import { detachTool, nodeChildEnv } from "../console-core/platform/programs.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { encodedCommand, startHidden } from "../console-core/platform/start-process.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";

export const RESTART_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "restart.mjs");

/** Метка готовности помощника: { token, pid }. */
export const restartReadyFile = (env = process.env) => join(consoleHome(env), "runtime", "restart-ready.json");

// Замок старше этого — от упавшего помощника, даже если его pid достался другому процессу.
const LOCK_STALE_MS = 10 * 60_000;

/**
 * Замок «помощник один за раз» (общий, file-lock.mjs). Функция, которая его снимает, — взят;
 * null — работает другой помощник (живой pid, замок свежий). Брошенный замок упавшего помощника
 * берёт ровно один из пришедших разом. Свой номер в чужом замке — от умершего: помощник берёт замок один раз.
 */
export const takeRestartLock = (file, { isAlive = pidAlive } = {}) =>
  tryFileLock(file, { staleMs: LOCK_STALE_MS, alive: (pid) => pid !== process.pid && isAlive(pid) });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const readMark = (file) => readJsonOrDefault(file, null);
const readyToken = (file) => readMark(file)?.token ?? null;

/** Ждать метку с этим токеном; true — пришла. */
async function waitReady(file, token, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (existsSync(file) && readyToken(file) === token) return true;
    await sleep(100);
  } while (Date.now() < deadline);
  return false;
}

/** Обычный отдельный процесс: detached, без окна и без общего ввода-вывода с сервером. */
function startDetached({ node, args, env, spawnImpl }) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(node, args, { detached: true, stdio: "ignore", windowsHide: true, env });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(child.pid ?? null); });
  });
}

/** Команда PowerShell: Start-Process помощника в скрытом окне, на выходе — его pid. */
export function startProcessCommand(node, args) {
  // В путях Windows кавычек не бывает; каждое слово — в двойных кавычках из-за пробелов.
  const argumentList = args.map((a) => `"${a}"`).join(" ");
  return [
    "$ErrorActionPreference = 'Stop'",
    startHidden(node, argumentList),
    "[Console]::Out.Write($p.Id)",
  ].join("; ");
}

/** Командная строка sh: помощник в фоне под nohup, на выходе — его pid. */
export const NOHUP_SCRIPT = 'nohup "$0" "$@" >/dev/null 2>&1 </dev/null & echo $!';

/** Запустить вспомогательную программу и дождаться её выхода; её вывод — pid помощника. */
function startVia({ program, args, env, spawnImpl, timeoutMs = 20_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(program, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, env });
    let out = "";
    const timer = setTimeout(() => { try { child.kill(); } catch { /* уже вышел */ } reject(new Error(`timeout ${Math.round(timeoutMs / 1000)} s`)); }, timeoutMs);
    child.stdout?.on("data", (c) => { out += c; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    // exit приходит и раньше, чем прочитан вывод: pid помощника тогда терялся, и запоздавшего
    // помощника второго способа было не завершить (CI Linux, 30.12.2026). Вывод дочитывается до
    // конца потока, но не дольше 2 с: помощник, унаследовавший поток, не держит ответ.
    let ended = false;
    const end = new Promise((done) => { if (!child.stdout) return done(); child.stdout.once("end", done); child.stdout.once("close", done); });
    end.then(() => { ended = true; });
    child.once("exit", async (code) => {
      clearTimeout(timer);
      if (!ended) await Promise.race([end, new Promise((done) => setTimeout(done, 2000))]);
      if (code !== 0) return reject(new Error(`exit ${code}`));
      const pid = Number.parseInt(out.trim(), 10);
      resolve(Number.isInteger(pid) ? pid : null);
    });
  });
}

/** Способы запуска по порядку: сначала обычный, потом более отвязанный. */
export function restartMethods(platform = process.platform) {
  return ["detached", detachTool(platform)];
}

/**
 * Запустить помощника перезапуска и убедиться, что он работает. Возвращает
 * { method, pid }; не запустился ни одним способом — TextError server.restart_not_started.
 */
export async function launchRestartHelper({
  env = process.env, serverPid = process.pid, script = RESTART_SCRIPT, node = process.execPath, extraArgs = [],
  platform = process.platform, spawnImpl = spawn, readyTimeoutMs = 10_000, kill = (pid) => process.kill(pid),
} = {}) {
  const file = restartReadyFile(env);
  const childEnv = nodeChildEnv(env);
  const tried = [];
  for (const method of restartMethods(platform)) {
    const token = randomBytes(12).toString("hex");
    rmSync(file, { force: true });
    const args = [script, "--wait-pid", String(serverPid), "--ready", token, ...extraArgs];
    let pid = null;
    try {
      if (method === "detached") pid = await startDetached({ node, args, env: childEnv, spawnImpl });
      else if (method === "start-process") {
        pid = await startVia({ program: windowsProgram("powershell.exe", { platform }), args: encodedCommand(startProcessCommand(node, args)), env: windowsPowerShellEnv(childEnv), spawnImpl });
      } else pid = await startVia({ program: "/bin/sh", args: ["-c", NOHUP_SCRIPT, node, ...args], env: childEnv, spawnImpl });
    } catch (error) {
      tried.push(`${method}: ${error.message}`);
      continue;
    }
    // Последняя проверка — сразу перед отказом: помощник мог успеть в последний миг.
    if (await waitReady(file, token, readyTimeoutMs) || readyToken(file) === token) {
      rmSync(file, { force: true });
      return { method, pid };
    }
    tried.push(`${method}: no ready mark in ${Math.round(readyTimeoutMs / 1000)} s`);
    // Запоздавший помощник не должен работать вторым рядом со следующим: его pid — свой и из метки.
    const late = readMark(file)?.pid;
    for (const victim of new Set([pid, late].filter((n) => Number.isInteger(n) && n > 0 && n !== serverPid))) {
      try { kill(victim); } catch { /* уже вышел */ }
    }
    rmSync(file, { force: true });
  }
  throw new TextError("server.restart_not_started", { details: tried.join("; ") });
}
