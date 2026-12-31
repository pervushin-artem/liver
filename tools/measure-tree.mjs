// Замер запуска и снятия процесса с потомками (console-core/platform/process-tree.mjs) — шаг
// «Measure process tree» в .github/workflows/checks.yml, только Windows: на Linux и macOS это
// обычный spawn своей группой. Сколько стоит обёртка с заданием: память, пока процесс работает,
// время запуска, время остановки — рядом с запуском без неё и запасным путём по снимку. Только
// отчёт: числа сборку не валят.
//
//   node tools/measure-tree.mjs [--runs <число>]

import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isMain } from "../console-core/platform/is-main.mjs";
import { createWindowsHelper } from "../console-core/platform/process-memory.mjs";
import { killTree, prepareTree, spawnTree, wrapperPid } from "../console-core/platform/process-tree.mjs";
import { processUsage } from "../console-core/platform/process-usage.mjs";

/** Середина и худшее, мс. */
export function spread(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { median: Math.round(sorted[Math.floor(sorted.length / 2)]), max: Math.round(sorted.at(-1)) };
}

/** Строки таблицы итога. */
export function summary(r) {
  const ms = (values) => { const s = spread(values); return `${s.median} ms (max ${s.max})`; };
  return ["| Process tree (Windows) | Direct | In a job |", "|---|---|---|",
    `| First output of node | ${ms(r.start.direct)} | ${ms(r.start.wrapped)} |`,
    `| Stop, blocking | snapshot: ${ms(r.stop.snapshot)} | job: ${ms(r.stop.job)}; bound: ${ms(r.stop.bound)} |`,
    `| Wrapper memory while running | — | private ${(r.privateBytes / 1024 / 1024).toFixed(1)} MB, working set ${(r.workingSet / 1024 / 1024).toFixed(1)} MB |`,
    `| Preparation in a node process (build, probe), not blocking | — | ${Math.round(r.firstUse)} ms |`].join("\n");
}

const PROGRAM = ["-e", "console.log(1); setInterval(() => {}, 1000)"];
const OPTIONS = { stdio: ["ignore", "pipe", "ignore"], windowsHide: true };

async function started(start) {
  const from = performance.now();
  const child = start();
  await new Promise((done, fail) => { child.stdout.once("data", done); child.once("error", fail); child.once("exit", (code) => fail(new Error(`exit ${code}`))); });
  return { child, ms: performance.now() - from };
}

async function stopped(child, options) {
  const exit = new Promise((done) => child.once("exit", done));
  const from = performance.now();
  killTree(child, options);
  const ms = performance.now() - from;
  await exit;
  return ms;
}

async function measure(runs) {
  const r = { start: { direct: [], wrapped: [] }, stop: { snapshot: [], job: [], bound: [] } };
  const direct = () => started(() => spawn(process.execPath, PROGRAM, { ...OPTIONS, windowsHide: true }));
  const wrapped = (bound) => started(() => spawnTree(process.execPath, PROGRAM, { ...OPTIONS, bound }));
  await stopped((await direct()).child); // прогреть кэш файлов
  const from = performance.now();
  await prepareTree(); // сборка и проба, цикл событий свободен
  r.firstUse = performance.now() - from;
  const first = spawnTree(process.execPath, PROGRAM, OPTIONS);
  if (!wrapperPid(first)) throw new Error("no wrapper on this machine");
  const helper = createWindowsHelper();
  await new Promise((done) => setTimeout(done, 5_000));
  r.workingSet = (await processUsage()).find((row) => row.pid === first.pid)?.bytes ?? 0;
  r.privateBytes = (await helper.take()).rows.find((row) => row.pid === first.pid)?.bytes ?? 0;
  helper.close();
  await stopped(first);
  for (let i = 0; i < runs; i++) {
    const plain = await direct();
    r.start.direct.push(plain.ms);
    r.stop.snapshot.push(await stopped(plain.child));
    const own = await wrapped(false);
    r.start.wrapped.push(own.ms);
    let fallback = false;
    r.stop.job.push(await stopped(own.child, { snapshot: () => { fallback = true; return []; } }));
    if (fallback) throw new Error("the job was not stopped by the wrapper");
    r.stop.bound.push(await stopped((await wrapped(true)).child));
  }
  return r;
}

if (isMain(import.meta.url)) {
  const at = process.argv.indexOf("--runs");
  // Обёртка собирается в каталоге панели: у замера он свой, временный.
  const home = mkdtempSync(join(tmpdir(), "liver-measure-tree-"));
  process.env.AGENT_CONSOLE_HOME = join(home, "panel");
  try {
    const text = summary(await measure(at < 0 ? 10 : Number(process.argv[at + 1])));
    console.log(text);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${text}\n`);
  } catch (error) {
    console.error(`process tree measure failed: ${error.message}`);
    process.exitCode = 1;
  } finally {
    try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (error) { console.warn(`warning: remove the temporary folder: ${error.message}`); }
  }
  process.exit();
}
