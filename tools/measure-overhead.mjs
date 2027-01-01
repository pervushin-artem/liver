// Замер постоянных процессов панели при работающем агенте (.github/workflows/checks.yml, шаг
// «Measure overhead»): сколько памяти и процессора занимает слушатель таймеров
// (console-core/timer-listener.mjs), пока он ждёт событие, и таблица процессов службы
// (console-core/platform/process-table.mjs) на тике в секунду. Только отчёт: числа сборку не
// валят; валит замер, который не смог запустить вариант (код 1).
//
//   node tools/measure-overhead.mjs [--idle <секунд>] [--label <имя>] [--only <вариант>,…]
//
// Слушатель запускается так, как его запускает сессия Claude: подставная «сессия» — отдельный
// процесс node, её номер — в CLAUDE_PID, на stdin — JSON хука SessionStart, данные панели — временная
// папка. Варианты: голый node для сравнения, слушатель с флагами Node из хука и без них, и та же
// команда хука через оболочку, как её исполняет Claude Code (Git Bash на Windows, /bin/sh на Linux
// и macOS) — с оболочкой и консолью (conhost на Windows). Память — рабочий набор (Windows) или
// RSS (Linux, macOS) каждого процесса дерева, как у замера окна (tools/measure-window.mjs). После
// замера «сессия» закрывается, и замер отмечает, ушёл ли каждый слушатель вместе с ней.
// Таблица процессов — процесс node, который раз в секунду, как тик службы, снимает процессы
// (refresh) и спрашивает опознание, фоновую работу и память своего номера; на Windows в её
// дереве — постоянный помощник снимков (powershell.exe с C#), на Linux и macOS — /proc и ps
// на каждый вопрос. Таблица с замками — то же и вдобавок замок супервизора
// (console-core/platform/win-mutex.mjs) и проба замка агента на каждом тике: на Windows — тем же
// помощником, его дерево должно остаться одним powershell.exe; на Linux и macOS — сокеты.
// Итог — строки в журнал задания и таблица в $GITHUB_STEP_SUMMARY.

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isMain } from "../console-core/platform/is-main.mjs";
import { killTree, prepareTree, spawnTree, wrapperPid } from "../console-core/platform/process-tree.mjs";
import { helperProcessName } from "../console-core/platform/process-memory.mjs";
import { processUsage, treeOf } from "../console-core/platform/process-usage.mjs";
import { hookShellCommand, shellArg } from "../console-core/platform/shell.mjs";
import { LISTENER_NODE_FLAGS } from "../console-core/timer-listener-flags.mjs";
import { idleUsage, measureEnv } from "./measure-window.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const LISTENER = join(REPO, "console-core", "timer-listener.mjs");
const PROCESS_TABLE = pathToFileURL(join(REPO, "console-core", "platform", "process-table.mjs")).href;
const PROCESS_MEMORY = pathToFileURL(join(REPO, "console-core", "platform", "process-memory.mjs")).href;
const INSTANCE_LOCKS = pathToFileURL(join(REPO, "console-core", "platform", "win-mutex.mjs")).href;
const MB = 1024 * 1024;
/** Сколько ждать готовности: слушатель занял место, таблица сняла процессы (помощник Windows собрал C#). */
const READY_TIMEOUT_MS = 60_000;
/** После того как все готовы, — дать им успокоиться до начала замера. */
const SETTLE_MS = 5_000;
/** Сколько ждать, пока слушатели уйдут вслед за закрытой сессией (опрос — раз в секунду). */
const EXIT_TIMEOUT_MS = 10_000;

/**
 * Варианты замера. kind: node — голый node, ждущий таймером (нижняя граница); listener —
 * слушатель напрямую; hook — команда хука через оболочку Claude Code; table — таблица
 * процессов службы на тике в секунду; locks — она же с замками экземпляров на общем помощнике.
 * flags — флаги Node.
 */
export const VARIANTS = Object.freeze([
  { name: "node idle", kind: "node", flags: [] },
  { name: "listener without flags", kind: "listener", flags: [] },
  { name: "listener as hook", kind: "listener", flags: LISTENER_NODE_FLAGS },
  { name: "hook command", kind: "hook", flags: LISTENER_NODE_FLAGS },
  { name: "process table every 1 s", kind: "table", flags: [] },
  { name: "process table and locks every 1 s", kind: "locks", flags: [] },
]);

/** Слушатель ли вариант: ждёт ли его замер на месте и уходит ли он вместе с «сессией». */
const listens = (variant) => variant.kind === "listener" || variant.kind === "hook";

/** Параметры командной строки → {idleS, label, only}. */
export function parseArgs(argv) {
  const out = { idleS: 60, label: `${process.platform}-${process.arch}`, only: null };
  for (let i = 0; i < argv.length; i += 2) {
    const [name, value] = [argv[i], argv[i + 1]];
    if (value === undefined) throw new Error(`${name}: no value`);
    if (name === "--idle") out.idleS = Number(value);
    else if (name === "--label") out.label = value;
    else if (name === "--only") out.only = value.split(",").map((s) => s.trim()).filter(Boolean);
    else throw new Error(`unknown option ${name}`);
  }
  if (!(out.idleS > 0)) throw new Error("--idle: seconds > 0");
  const unknown = (out.only ?? []).filter((n) => !VARIANTS.some((v) => v.name === n));
  if (unknown.length) throw new Error(`unknown variant: ${unknown.join(", ")}`);
  return out;
}

/** Команда варианта → [программа, …аргументы] или null (нет оболочки хука на этой машине). */
export function variantCommand(variant, { agent, home, node = process.execPath, listener = LISTENER, table = PROCESS_TABLE, memory = PROCESS_MEMORY, locks = INSTANCE_LOCKS,
  runDir = "", ready = "", platform = process.platform, env = process.env, exists } = {}) {
  if (variant.kind === "node") return [node, ...variant.flags, "-e", "setInterval(() => {}, 1000)"];
  // Тик службы. Первый удавшийся снимок — файл ready: до него помощник Windows ещё собирает C#, и в
  // его дереве — компилятор со своими консолями; замер до готовности измерил бы сборку, а не простой.
  const tick = (more = "") => `let told = false; setInterval(async () => { const ok = await t.refresh(); t.processIdentity(process.pid); t.hasBackgroundWork(process.pid); t.processMemoryMb([process.pid]);${more}`
    + ` if (ok && !told) { told = true; require("node:fs").writeFileSync(${JSON.stringify(ready)}, ""); } }, 1000); });`;
  if (variant.kind === "locks") {
    // Помощник создаётся на любой системе, но поднимается, только если его спросят (Windows).
    // Замок не взят — код 3: замер увидит вышедший вариант и упадёт, а не измерит пустое.
    return [node, ...variant.flags, "-e", `Promise.all([import(${JSON.stringify(table)}), import(${JSON.stringify(memory)}), import(${JSON.stringify(locks)})])`
      + ".then(async ([{ createProcessTable }, { createWindowsHelper }, { createInstanceLocks }]) => {"
      + ` const runDir = ${JSON.stringify(runDir)};`
      + " const helper = createWindowsHelper(); const t = createProcessTable({ helper }); const l = createInstanceLocks({ helper, runDir });"
      + " if (!(await l.holdSupervisor(process.env))) process.exit(3);"
      + ` ${tick(" await l.agentHeld(process.env.AGENT_CONSOLE_HOME);")}`];
  }
  if (variant.kind === "table") {
    return [node, ...variant.flags, "-e", `import(${JSON.stringify(table)}).then(({ createProcessTable }) => { const t = createProcessTable(); ${tick()}`];
  }
  const args = ["--agent", agent, "--home", home];
  if (variant.kind === "listener") return [node, ...variant.flags, listener, ...args];
  const command = [shellArg(node, platform), ...variant.flags, shellArg(listener, platform), "--agent", agent, "--home", shellArg(home, platform)].join(" ");
  return hookShellCommand(command, { platform, env, ...(exists ? { exists } : {}) });
}

/** Самый большой процесс дерева root (обычно сам node), байты. */
export function largest(rows, root) {
  const tree = treeOf(rows, root);
  return rows.filter((r) => tree.has(r.pid)).reduce((max, r) => Math.max(max, r.bytes ?? 0), 0);
}

/**
 * Сколько разных помощников снимков (helperProcessName) было в дереве root по снимкам за замер: два —
 * и когда они стоят рядом, и когда второй сменил упавшего. null — система без помощника.
 */
export function helperCount(snapshots, root, platform = process.platform) {
  const helper = helperProcessName(platform);
  if (!helper) return null;
  const seen = new Set();
  for (const rows of snapshots) {
    const tree = treeOf(rows, root);
    for (const r of rows) if (tree.has(r.pid) && String(r.name ?? "").toLowerCase() === helper) seen.add(r.pid);
  }
  return seen.size;
}

const mb = (bytes) => (bytes / MB).toFixed(1);
const verdict = (left) => (left === null ? "—" : left ? "yes" : "NO");

/** Строка итога варианта для журнала задания. */
export function summaryLine(label, r) {
  if (r.skipped) return `overhead ${label}: ${r.name}: skipped (${r.skipped})`;
  return `overhead ${label}: ${r.name}: memory ${mb(r.usage.bytes)} MB in ${r.usage.processes} processes (largest ${mb(r.largest)} MB), idle CPU ${(r.usage.cpuMs / 1000).toFixed(2)} s over ${r.idleS} s, left with session: ${verdict(r.left)}${r.helpers == null ? "" : `, snapshot helpers: ${r.helpers}`}`;
}

export const SUMMARY_HEADER = "| System | Variant | Memory (processes) | Largest process | Idle CPU | Left with session |\n|---|---|---|---|---|---|";
/** Строка таблицы $GITHUB_STEP_SUMMARY. */
export function summaryRow(label, r) {
  if (r.skipped) return `| ${label} | ${r.name} | skipped: ${r.skipped} | — | — | — |`;
  return `| ${label} | ${r.name} | ${mb(r.usage.bytes)} MB (${r.usage.processes}) | ${mb(r.largest)} MB | ${(r.usage.cpuMs / 1000).toFixed(2)} s / ${r.idleS} s | ${verdict(r.left)} |`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function measure(options) {
  const home = mkdtempSync(join(tmpdir(), "liver-overhead-"));
  // Сокеты замков Linux и macOS — в коротком каталоге: путь сокета не длиннее 103 байт, а
  // временная папка macOS и без того ~50.
  const runDir = mkdtempSync(join(tmpdir(), "lv-"));
  const env = measureEnv(home);
  const panelHome = env.AGENT_CONSOLE_HOME;
  mkdirSync(panelHome, { recursive: true });
  // Обёртку процессов (tree-job-tool.mjs) этот процесс собирает сам — тоже во временных данных.
  process.env.AGENT_CONSOLE_HOME = panelHome;
  await prepareTree();
  const variants = VARIANTS.filter((v) => !options.only || options.only.includes(v.name));
  // «Сессия Claude» — отдельный процесс: его закрытие проверяет, что слушатели уходят вместе с ней.
  const session = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  const runs = [];
  try {
    variants.forEach((variant, i) => {
      const agent = `probe-${i + 1}`;
      const ready = listens(variant) ? join(panelHome, "timers", "listeners", `${agent}.json`) : variant.kind === "node" ? null : join(home, `${agent}.ready`);
      const command = variantCommand(variant, { agent, home: panelHome, runDir, ready });
      if (!command) { runs.push({ variant, skipped: "no hook shell on this machine" }); return; }
      const [program, ...args] = command;
      const child = spawnTree(program, args, { env: { ...env, CLAUDE_PID: String(session.pid) }, stdio: ["pipe", "ignore", "pipe"], windowsHide: true, bound: true });
      const run = { variant, ready, child, exited: null, stderr: "" };
      child.stderr.on("data", (chunk) => { run.stderr = (run.stderr + chunk).slice(-2000); });
      child.on("exit", (code, signal) => { run.exited = code ?? signal; });
      child.on("error", (error) => { run.exited = error.message; });
      child.stdin.on("error", () => { /* вариант вышел раньше, чем прочёл stdin, — это видно по exited */ });
      if (listens(variant)) child.stdin.end(JSON.stringify({ session_id: "measure", hook_event_name: "SessionStart" }));
      runs.push(run);
    });
    const listeners = runs.filter((r) => r.child && listens(r.variant));
    const deadline = Date.now() + READY_TIMEOUT_MS;
    const waiting = () => runs.filter((r) => r.ready && !existsSync(r.ready));
    while (waiting().length) {
      const dead = runs.find((r) => r.child && r.exited !== null);
      if (dead) throw new Error(`${dead.variant.name} exited (${dead.exited}) before it was ready${dead.stderr ? `: ${dead.stderr.trim()}` : ""}`);
      if (Date.now() > deadline) throw new Error(`not ready in ${READY_TIMEOUT_MS / 1000} s: ${waiting().map((r) => r.variant.name).join(", ")}`);
      await sleep(200);
    }
    await sleep(SETTLE_MS);
    const before = await processUsage();
    await sleep(options.idleS * 1000);
    const after = await processUsage();
    const dead = runs.find((r) => r.child && r.exited !== null);
    if (dead) throw new Error(`${dead.variant.name} exited (${dead.exited}) while measuring${dead.stderr ? `: ${dead.stderr.trim()}` : ""}`);
    for (const r of runs) {
      if (!r.child) continue;
      r.usage = idleUsage(before, after, r.child.pid, wrapperPid(r.child));
      r.largest = largest(after, r.child.pid);
      if (r.variant.kind === "table" || r.variant.kind === "locks") r.helpers = helperCount([before, after], r.child.pid);
    }
    session.kill();
    const exitBy = Date.now() + EXIT_TIMEOUT_MS;
    while (Date.now() < exitBy && listeners.some((r) => r.exited === null)) await sleep(200);
    return runs.map((r) => ({
      name: r.variant.name, idleS: options.idleS, skipped: r.skipped, usage: r.usage, largest: r.largest, helpers: r.helpers,
      left: listens(r.variant) ? r.exited !== null : null,
    }));
  } finally {
    session.kill();
    for (const r of runs) if (r.child && r.exited === null) killTree(r.child);
    await sleep(1000);
    for (const dir of [home, runDir]) {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch (error) { console.warn(`warning: remove the temporary folder: ${error.message}`); }
    }
  }
}

if (isMain(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const results = await measure(options);
    for (const r of results) console.log(summaryLine(options.label, r));
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary) {
      const empty = !existsSync(summary) || !readFileSync(summary, "utf8").includes(SUMMARY_HEADER.split("\n")[0]);
      appendFileSync(summary, `${empty ? `${SUMMARY_HEADER}\n` : ""}${results.map((r) => summaryRow(options.label, r)).join("\n")}\n`);
    }
    process.exit(0);
  } catch (error) {
    console.error(`overhead measure failed: ${error.message}`);
    process.exit(1);
  }
}
