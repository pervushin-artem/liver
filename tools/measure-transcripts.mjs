// Цена прохода по фактам агентов Claude общего режима (console-core/claude-shared-facts.mjs) на больших
// транскриптах: служба спрашивает их каждые несколько секунд у всех агентов. Шаг checks.yml «Measure
// transcripts»; только отчёт — валит лишь неверный ответ о состоянии (код 1).
//
//   node tools/measure-transcripts.mjs [--mb <размер>] [--agents <число>] [--label <имя>]
//
// Транскрипт один, у агентов на него жёсткие ссылки: у каждого своя сессия и свой файл, а диска — на
// один. Проходы: первый (поиск от конца файла), без изменений (одни stat) и после новой записи (чтение
// дописанного у каждого). Для сравнения — чтение файла целиком. Время — медиана и худший проход.
// То же у супервизора PowerShell — tools/measure-transcripts.ps1.

import { closeSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { createClaudeFacts } from "../console-core/claude-shared-facts.mjs";
import { isMain } from "../console-core/platform/is-main.mjs";

const MB = 1024 * 1024;
const QUIET_PASSES = 200;
const CHANGED_PASSES = 40;

/** Параметры командной строки → { mb, agents, label }. */
export function parseArgs(argv) {
  const out = { mb: 300, agents: 20, label: `${process.platform}-${process.arch}` };
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].replace(/^--/, "");
    if (!Object.hasOwn(out, name) || argv[i + 1] === undefined) throw new Error(`unknown option ${argv[i]}`);
    out[name] = name === "label" ? argv[i + 1] : Number(argv[i + 1]);
  }
  if (!(out.mb > 0) || !(Number.isInteger(out.agents) && out.agents > 0)) throw new Error("--mb and --agents: numbers > 0");
  return out;
}

const spread = (values) => { const sorted = [...values].sort((a, b) => a - b); return { median: sorted[Math.floor(sorted.length / 2)], max: sorted.at(-1) }; };
const record = (type, content) => `${JSON.stringify({ type, timestamp: new Date().toISOString(), message: { content } })}\n`;
const session = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;

function measure({ mb, agents }) {
  const dir = mkdtempSync(join(tmpdir(), "liver-transcripts-"));
  const project = join(dir, "projects", "p");
  mkdirSync(project, { recursive: true });
  const file = join(project, `${session(0)}.jsonl`);
  const fd = openSync(file, "a");
  try {
    // Записи по ~4 КБ, как ответы инструментов.
    const block = record("user", [{ type: "tool_result", content: "x".repeat(4000) }]).repeat(256);
    for (let size = 0; size < mb * MB; size += block.length) writeSync(fd, block);
    for (let i = 1; i < agents; i++) linkSync(file, join(project, `${session(i)}.jsonl`));
    const facts = createClaudeFacts({ env: {}, projectsRoot: join(dir, "projects") });
    const pass = (state) => {
      const started = performance.now();
      const seen = Array.from({ length: agents }, (_, i) => facts.look({ agentId: `a${i}`, sessionId: session(i), channel: true }).state);
      const ms = performance.now() - started;
      if (seen.some((s) => s !== state)) throw new Error(`expected ${state}, got ${[...new Set(seen)].join(", ")}`);
      return ms;
    };
    const first = pass("working");
    const quiet = spread(Array.from({ length: QUIET_PASSES }, () => pass("working")));
    const changed = spread(Array.from({ length: CHANGED_PASSES }, (_, i) => {
      const idle = i % 2 === 0;
      writeSync(fd, record("assistant", [idle ? { type: "text", text: "готово" } : { type: "tool_use", name: "Bash" }]));
      return pass(idle ? "idle" : "working");
    }));
    const started = performance.now();
    readFileSync(file);
    return { first, quiet, changed, whole: performance.now() - started };
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
}

if (isMain(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const { first, quiet, changed, whole } = measure(options);
    const ms = (value) => `${value.toFixed(2)} ms`;
    console.log(`transcripts ${options.label}: ${options.agents} agents, ${options.mb} MB each: first pass ${ms(first)}; unchanged pass ${ms(quiet.median)} (worst ${ms(quiet.max)}); `
      + `changed pass ${ms(changed.median)} (worst ${ms(changed.max)}); reading one file whole ${ms(whole)}`);
  } catch (error) {
    console.error(`transcripts measure failed: ${error.message}`);
    process.exitCode = 1;
  }
}
