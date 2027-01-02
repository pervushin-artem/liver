// Замер окна программы Liver (.github/workflows/release.yml, шаг «Measure window»): сколько
// памяти занимают все процессы окна, сколько процессора они тратят, пока окно открыто и ничего
// не происходит, и сколько весит установочный файл. Только отчёт: числа сборку не валят, а
// окно, которое не открылось, — валит (код 1).
//
//   node tools/measure-window.mjs [--root <папка app Liver>] [--idle <секунд>] [--label <имя>]
//        [--package <файл или папка>]… [--tray] [--shell | -- <программа окна> <аргументы>…]   LIVER_TEST_SHOW=1 — на экране
//
// Данные — временная папка (профиль, AGENT_CONSOLE_*), не настоящие: шесть агентов, у двух — живой процесс.
// Сервер панели — в этом же процессе (web-panel/server.mjs из --root, как в тестах): в счёт окна он не идёт, его
// процессор за то же время, программы, которые он запускал, и запросы окна — отдельной строкой (server …). Окно получает ссылку входа от open.mjs, как обычно. Служба «работает» (свежий снимок с номером
// этого процесса): open.mjs не поднимает настоящую. Окно — по умолчанию Electron из
// <root>/desktop; --shell — своя оболочка: собранная в <root>/shell, а в установке — из <root>/runtime/shell; другая — командой после «--». Ей то же окружение:
// LIVER_TEST_REPORT=<файл> — свой профиль, на экран не выходить, строки JSON о загрузках
// ({"event":"load","url":"http://127.0.0.1:…"} — окно открыло панель; {"event":"error"} — нет).
// LIVER_TEST_SHOW=1 — показать окно на экране (только на одноразовой машине): иначе кадров оно не рисует, WebKit
// считает страницу скрытой, и замер льстит. Сравнивать окна — только так, и обоих с --tray. Память — полный рабочий набор (Windows) или RSS (Linux, macOS) каждого процесса окна:
// общие страницы посчитаны у каждого процесса. Второе число — без общих страниц (ownMemory в
// console-core/platform/process-usage.mjs): столько памяти вернётся, если окно закрыть; с памятью
// агентов сравнивать его. Службы WebKit на macOS — не дети окна: у своей оболочки в счёт идут
// появившиеся вместе с ней; у Electron их нет, а чужие за эту минуту могли бы появиться.
// Открытое окно измеряется дважды: сразу и не раньше, чем через минуту после загрузки панели (движок доделывает запуск).
// Память и процессор каждого процесса — отдельной строкой.
// --tray — ещё и окно в трее: сразу после закрытия, через срок, за который своя оболочка отпускает
// страницу (PAGE_RELEASE_MS в console-core/platform/desktop.mjs), и снова открытое, с временем от
// команды до первого снимка агентов на странице. Программа должна понимать LIVER_TEST_COMMAND (close, open) второго
// запуска и записывать в отчёт событие command.
// Итог — одна строка на состояние в журнал задания и строка таблицы в $GITHUB_STEP_SUMMARY.

import { spawn } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isMain } from "../console-core/platform/is-main.mjs";
import { PAGE_RELEASE_MS, electronBinary, shellBinary } from "../console-core/platform/desktop.mjs";
import { placedShell } from "../console-core/window-shell.mjs";
import { killTree, prepareTree, spawnTree, wrapperPid } from "../console-core/platform/process-tree.mjs";
import { detachedWebServices, exitedChildrenCpuMs, ownMemory, processUsage, treeOf } from "../console-core/platform/process-usage.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const MB = 1024 * 1024;
/** Сколько ждать, пока окно откроет панель. */
const START_TIMEOUT_MS = 120_000;
/** После загрузки панели — дать окну успокоиться до начала замера. */
const SETTLE_MS = 10_000;
/** Второй замер открытого окна начинается не раньше: первую минуту движок ещё доделывает запуск. */
const WARM_MS = 60_000;
/** Окно, только что убранное в трей: успокоиться и измерить раньше, чем страница будет отпущена. */
const TRAY_SETTLE_MS = 5000;
const TRAY_IDLE_S = 15;

/** Параметры командной строки → {root, idleS, label, packages, tray, shell, command}. */
export function parseArgs(argv) {
  const out = { root: REPO, idleS: 60, label: `${process.platform}-${process.arch}`, packages: [], tray: false, shell: false, command: null };
  const cut = argv.indexOf("--");
  const own = cut < 0 ? argv : argv.slice(0, cut);
  if (cut >= 0) out.command = argv.slice(cut + 1);
  for (let i = 0; i < own.length; i++) {
    const [name, value] = [own[i], own[i + 1]];
    if (name === "--shell" || name === "--tray") { out[name.slice(2)] = true; continue; }
    if (value === undefined) throw new Error(`${name}: no value`);
    if (name === "--root") out.root = resolve(value);
    else if (name === "--idle") out.idleS = Number(value);
    else if (name === "--label") out.label = value;
    else if (name === "--package") out.packages.push(resolve(value));
    else throw new Error(`unknown option ${name}`);
    i++;
  }
  if (!(out.idleS > 0)) throw new Error("--idle: seconds > 0");
  if (out.command && !out.command.length) throw new Error("-- without a program");
  if (out.command && out.shell) throw new Error("--shell or --, not both");
  return out;
}

// Переменные, которые ведут в живое этой машины: сессия агента, Telegram, движки, профиль.
const LIVE = /^(AGENT_|TELEGRAM_|CODEX_|CLAUDE_|OLLAMA_|LMSTUDIO_|ELECTRON_RUN_AS_NODE$|XDG_(CONFIG|DATA|CACHE|STATE)_HOME$|USERPROFILE$|HOME$|HOMEDRIVE$|HOMEPATH$|APPDATA$|LOCALAPPDATA$)/i;

/** Окружение замера: всё живое снято, профиль и данные панели — внутри home. */
export function measureEnv(home, base = process.env) {
  const env = Object.fromEntries(Object.entries(base).filter(([name]) => !LIVE.test(name)));
  return {
    ...env,
    USERPROFILE: home, HOME: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), XDG_CACHE_HOME: join(home, ".cache"),
    AGENT_CONSOLE_HOME: join(home, "panel"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(home, "claude"),
    AGENT_CONSOLE_CODEX_CHANNELS: join(home, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(home, "secretary"),
    LIVER_TEST_REPORT: join(home, "report.jsonl"), LIVER_NODE: process.execPath,
  };
}

/** Номера процессов окна: дерево root без обёртки замера и процессы вне его дерева. */
function windowTree(rows, root, skip = null, extra = []) {
  const tree = treeOf(rows, root);
  tree.delete(skip);
  for (const pid of extra) if (rows.some((r) => r.pid === pid)) tree.add(pid);
  return tree;
}

/**
 * Итог по двум снимкам процессов (processUsage): дерево окна root в конце, его память и
 * процессор за время между снимками (процесс, которого в начале не было, — всё его время).
 * skip — номер обёртки самого замера (wrapperPid): она в дереве, но не в счёт. extra — процессы
 * окна вне его дерева (detachedWebServices).
 */
export function idleUsage(before, after, root, skip = null, extra = []) {
  const tree = windowTree(after, root, skip, extra);
  const start = new Map(before.map((r) => [r.pid, r.cpuMs]));
  let bytes = 0, cpuMs = 0, unknown = 0;
  for (const r of after) {
    if (!tree.has(r.pid)) continue;
    if (r.bytes === null || r.cpuMs === null) unknown += 1;
    bytes += r.bytes ?? 0;
    cpuMs += Math.max(0, (r.cpuMs ?? 0) - (start.get(r.pid) ?? 0));
  }
  return { processes: tree.size, bytes, cpuMs, unknown };
}

/** Процессор ещё работающих программ сервера за время между снимками: дети self, кроме чужих деревьев roots. */
export function helperCpuMs(before, after, self, roots) {
  const start = new Map(before.map((r) => [r.pid, r.cpuMs]));
  const others = new Set(roots.flatMap((root) => [...treeOf(after, root)]));
  // Программа, которой в начале не было, — в том числе сам второй снимок: не в счёт.
  return after.filter((r) => r.pid !== self && treeOf(after, self).has(r.pid) && !others.has(r.pid) && start.has(r.pid))
    .reduce((sum, r) => sum + Math.max(0, (r.cpuMs ?? 0) - (start.get(r.pid) ?? 0)), 0);
}

/** Сервер панели за то же время. */
export function serverLine({ label, idleS, server }) {
  return `server ${label}: CPU ${(server.cpuMs / 1000).toFixed(2)} s, programs it started ${server.programs} (${server.programsMs === null ? "CPU unknown" : `${(server.programsMs / 1000).toFixed(2)} s`}), ${server.requests} requests over ${idleS} s`;
}

/** Размер файла или папки целиком, байты. */
export function sizeOf(path) {
  const st = statSync(path);
  if (!st.isDirectory()) return st.size;
  return readdirSync(path).reduce((sum, name) => sum + sizeOf(join(path, name)), 0);
}

const mb = (bytes) => (bytes / MB).toFixed(1);

/** Одна строка итога для журнала задания. */
export function summaryLine({ label, usage, own, idleS, packages }) {
  const parts = [`window ${label}: memory ${mb(usage.bytes)} MB in ${usage.processes} processes`, `${mb(own)} MB without shared pages`, `idle CPU ${(usage.cpuMs / 1000).toFixed(2)} s over ${idleS} s`];
  for (const p of packages) parts.push(`${basename(p.path)} ${mb(p.bytes)} MB`);
  if (usage.unknown) parts.push(`${usage.unknown} processes not readable`);
  return parts.join(", ");
}

/** Каждый процесс окна: чем занят, память без общих страниц (memory — ownMemory) и процессор между снимками before и after. */
export function eachLine(label, memory, before, after) {
  const [start, end] = [before, after].map((rows) => new Map(rows.map((row) => [row.pid, row])));
  const parts = [...memory].sort(([, a], [, b]) => b.bytes - a.bytes).map(([pid, { bytes, name }]) => {
    const { cpuMs = 0, role } = end.get(pid) ?? {};
    return `${[name, role].filter(Boolean).join(" ")} ${mb(bytes)} MB ${(Math.max(0, cpuMs - (start.get(pid)?.cpuMs ?? 0)) / 1000).toFixed(2)} s`;
  });
  return `window ${label}, by process: ${parts.join(", ")}`;
}

/** Строка таблицы $GITHUB_STEP_SUMMARY; header — заголовок таблицы (если файл ещё пуст). */
export function summaryRow({ label, usage, own, idleS, packages }) {
  return `| ${label} | ${mb(usage.bytes)} MB (${usage.processes}) | ${mb(own)} MB | ${(usage.cpuMs / 1000).toFixed(2)} s / ${idleS} s | ${packages.map((p) => `${basename(p.path)} ${mb(p.bytes)} MB`).join(", ") || "—"} |`;
}
export const SUMMARY_HEADER = "| Window | Memory (processes) | Without shared pages | Idle CPU | Package |\n|---|---|---|---|---|";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Строка, которую окно ещё дописывает, — не событие: прочтётся следующим разом.
const events = (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return {}; } }) : []);

/** Уборка: сбой уборки — предупреждение, а не провал замера (замер валит только окно). */
async function tidy(step, what) {
  try { await step(); } catch (error) { console.warn(`warning: ${what}: ${error.message}`); }
}

/** Вес пакета — только отчёт: файла нет — предупреждение и прочерк, а не провал. */
function packageSizes(paths) {
  const out = [];
  for (const path of paths) {
    try { out.push({ path, bytes: sizeOf(path) }); } catch (error) { console.warn(`warning: package ${path}: ${error.message}`); }
  }
  return out;
}

/** Своя оболочка: собранная в shell/, а в установке — готовая, из runtime/shell. */
function shellProgram(root, folder) {
  const program = [shellBinary(folder), placedShell({ home: join(root, "runtime", "shell") })].find((path) => path && existsSync(path));
  if (!program) throw new Error("no window program");
  return program;
}

// Живой агент без дела: процесс, память которого немного дрожит.
const AGENT = "let junk; setInterval(() => { junk = Buffer.alloc(Math.random() * 2 ** 21, 1); }, 1000)";

/** Реестр из шести агентов и их процессы: [{ key, kind, name, state, pid }]. */
async function addAgents(from, env, started) {
  const { createAgent, createProject } = await from("console-core/provision.mjs");
  createProject({ id: "home", name: "Home", workDir: join(env.HOME, "work") }, { env });
  return Array.from({ length: 6 }, (_, i) => {
    const kind = i < 4 ? "claude" : "codex", name = `agent-${i + 1}`;
    createAgent({ id: name, engine: kind, project: "home", purpose: `Agent ${i + 1}`, token: `${100000000 + i}:${"A".repeat(35)}`, allowedUsers: ["42"], prompt: "role" }, { env, writeToken: () => {} });
    if (i < 2) started.push(spawn(process.execPath, ["-e", AGENT], { stdio: "ignore", windowsHide: true }));
    return { key: `${kind}:${name}`, kind, name, state: i < 2 ? "idle" : "sleeping", label: i < 2 ? "idle" : "sleeping", pid: started[i]?.pid ?? null, rootPids: i < 2 ? [started[i].pid] : [] };
  });
}

/** Замеры по порядку: [{label, usage, own, idleS, packages}]. */
async function measure(options) {
  const home = mkdtempSync(join(tmpdir(), "liver-measure-"));
  const env = measureEnv(home);
  const agentProcesses = [];
  let serviceTimer = null, server = null, app = null, stderr = "", exited = null;
  try {
    // Код сервера панели кое-где берёт process.env сам: и он — на временных данных.
    for (const name of Object.keys(process.env)) if (LIVE.test(name)) delete process.env[name];
    Object.assign(process.env, env);
    const panelHome = env.AGENT_CONSOLE_HOME;
    mkdirSync(join(panelHome, "runtime"), { recursive: true });
    for (const dir of [env.APPDATA, env.LOCALAPPDATA, env.XDG_CONFIG_HOME]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(panelHome, "settings.json"), JSON.stringify({ language: "en" }));
    const from = (rel) => import(pathToFileURL(join(options.root, rel)).href);
    const startedAt = new Date().toISOString();
    const agents = (await addAgents(from, env, agentProcesses)).map((agent) => ({ ...agent, since: startedAt, lastActivity: startedAt }));
    // Как настоящая служба: раз в 5 с тот же снимок с новым временем и памятью живых агентов.
    const service = () => writeFileSync(join(panelHome, "runtime", "status.json"), JSON.stringify({ version: 1, supervisor: { pid: process.pid, mode: "headless", startedAt }, writtenAt: new Date().toISOString(),
      agents: agents.map((agent) => ({ ...agent, memoryMb: agent.pid ? 200 + Math.round(Math.random() * 9) : 0 })) }));
    service();
    serviceTimer = setInterval(service, 5000);
    const { panelSettingsPath } = await from("web-panel/settings.mjs");
    const { startServer } = await from("web-panel/server.mjs");
    // Аккаунты не подключены, обновлений нет: сервер не спрашивает ни сеть, ни git. Модели на этом
    // компьютере сервер спрашивает только со страницы «Модели», а окно стоит на обзоре.
    const accounts = { status: async () => ({ claude: { installed: false, connected: false, plan: "" }, codex: { installed: false, connected: false, plan: "" } }), loginClaude: async () => ({ opened: false }), loginCodex: async () => ({ authUrl: "" }) };
    const updater = { check: async () => ({ supported: false, current: null, latest: null, available: false, notes: "", target: null }), apply: async () => { throw new Error("no updates while measuring"); } };
    // Свободный порт, а не обычный панели: на машине может работать установленная панель.
    const secret = randomBytes(32).toString("base64url");
    server = await startServer({ env, port: 0, secret, startSupervisor: async () => {}, accounts, updater });
    writeFileSync(panelSettingsPath(env), JSON.stringify({ port: server.port, secret }));
    let requests = 0, programs = 0;
    server.server.on("request", (request) => { if (request.url.startsWith("/api/")) requests += 1; });
    subscribe("child_process", () => { programs += 1; });
    const folder = join(options.root, options.shell ? "shell" : "desktop");
    const [program, ...args] = options.command ?? [options.shell ? shellProgram(options.root, folder) : electronBinary(folder), folder];
    await prepareTree({ panelEnv: env });
    const webServices = async () => (options.shell ? [...await detachedWebServices()] : []);
    const servicesBefore = await webServices();
    app = spawnTree(program, args, { env, panelEnv: env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true, bound: true });
    app.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    app.on("exit", (code, signal) => { exited = code ?? signal; });
    app.on("error", (error) => { exited = error.message; });
    const deadline = Date.now() + START_TIMEOUT_MS;
    for (;;) {
      const seen = events(env.LIVER_TEST_REPORT);
      const failed = seen.find((e) => e.event === "error");
      if (failed) throw new Error(`the window shows an error: ${failed.message}`);
      if (seen.some((e) => e.event === "load" && String(e.url).startsWith("http://127.0.0.1:"))) break;
      if (exited !== null) throw new Error(`the window exited (${exited}) before opening the panel`);
      if (Date.now() > deadline) throw new Error(`the window did not open the panel in ${START_TIMEOUT_MS / 1000} s`);
      await sleep(500);
    }
    /** Память и процессор всех процессов окна за idleS секунд без дела. */
    const state = async (label, idleS, packages = []) => {
      const before = await processUsage();
      const exitedBefore = exitedChildrenCpuMs(), cpuBefore = process.cpuUsage();
      [requests, programs] = [0, 0];
      await sleep(idleS * 1000);
      const cpu = process.cpuUsage(cpuBefore);
      const seen = { cpuMs: (cpu.user + cpu.system) / 1000, requests, programs, programsMs: exitedBefore === null ? null : exitedChildrenCpuMs() - exitedBefore };
      if (exited !== null) throw new Error(`the window exited (${exited}) while measuring`);
      const after = await processUsage();
      const extra = (await webServices()).filter((pid) => !servicesBefore.includes(pid));
      const usage = idleUsage(before, after, app.pid, wrapperPid(app), extra);
      const memory = await ownMemory([...windowTree(after, app.pid, wrapperPid(app), extra)]);
      const own = [...memory.values()].reduce((sum, { bytes }) => sum + bytes, 0);
      const programsMs = seen.programsMs === null ? null : seen.programsMs + helperCpuMs(before, after, process.pid, [app.pid, ...agentProcesses.map(({ pid }) => pid)]);
      console.log(eachLine(label, memory, before, after));
      console.log(serverLine({ label, idleS, server: { ...seen, programsMs } }));
      return { label, usage, own, idleS, packages };
    };
    await sleep(SETTLE_MS);
    const loadedAt = Date.now() - SETTLE_MS;
    const results = [await state(options.label, options.idleS, packageSizes(options.packages))];
    await sleep(Math.max(0, loadedAt + WARM_MS - Date.now()));
    results.push(await state(`${options.label}, after a minute`, options.idleS));
    if (!options.tray) return results;

    /** Команда вторым запуском; вернёт время, когда её получило окно. */
    const command = async (name) => {
      const from = events(env.LIVER_TEST_REPORT).length;
      const second = spawn(program, args, { env: { ...env, LIVER_TEST_COMMAND: name }, stdio: "ignore", windowsHide: true });
      second.once("error", (error) => { exited = error.message; });
      for (const until = Date.now() + 30_000; Date.now() < until; await sleep(20)) {
        const got = events(env.LIVER_TEST_REPORT).slice(from).find((e) => e.event === "command" && e.command === name);
        if (got) return got.at;
      }
      throw new Error(`the window did not get the command ${name}`);
    };
    const closed = await command("close");
    await sleep(TRAY_SETTLE_MS);
    results.push(await state(`${options.label}, tray`, TRAY_IDLE_S));
    await sleep(Math.max(0, closed + PAGE_RELEASE_MS + SETTLE_MS - Date.now()));
    results.push(await state(`${options.label}, tray after ${PAGE_RELEASE_MS / 1000} s`, options.idleS));
    const seen = new Promise((done) => {
      // Страница загружена заново — первый снимок; осталась — спрашивает о переменах, а прежнее на ней и так.
      server.server.on("request", (request, response) => {
        if (request.url.startsWith("/api/live")) done(Date.now());
        else if (request.url.startsWith("/api/status")) response.once("finish", () => done(Date.now()));
      });
    });
    const openedAt = await command("open");
    const readyAt = await Promise.race([seen, sleep(START_TIMEOUT_MS).then(() => null)]);
    if (readyAt === null) throw new Error("the window opened from the tray shows no data");
    await sleep(SETTLE_MS);
    results.push(await state(`${options.label}, opened again in ${((readyAt - openedAt) / 1000).toFixed(2)} s`, TRAY_IDLE_S));
    return results;
  } catch (error) {
    if (stderr.trim()) error.message += `\n--- window stderr (tail) ---\n${stderr.trim()}`;
    throw error;
  } finally {
    if (app) await tidy(() => killTree(app), "stop the window");
    clearInterval(serviceTimer);
    for (const child of agentProcesses) child.kill();
    if (server) await tidy(() => { server.server.closeAllConnections?.(); return new Promise((r) => server.server.close(r)); }, "stop the panel server");
    await sleep(1000);
    await tidy(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }), "remove the temporary folder");
  }
}

if (isMain(import.meta.url)) {
  try {
    const results = await measure(parseArgs(process.argv.slice(2)));
    for (const result of results) console.log(summaryLine(result));
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary) {
      const empty = !existsSync(summary) || !readFileSync(summary, "utf8").includes(SUMMARY_HEADER.split("\n")[0]);
      appendFileSync(summary, `${empty ? `${SUMMARY_HEADER}\n` : ""}${results.map((result) => `${summaryRow(result)}\n`).join("")}`);
    }
    process.exit(0);
  } catch (error) {
    console.error(`window did not start: ${error.message}`);
    process.exit(1);
  }
}
