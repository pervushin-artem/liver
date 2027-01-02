// Все тесты Node на Linux и macOS со списком известных отказов (docs/ПЕРЕНОС.md).
//
// Список (tools/portable-known-failures.json) только сокращается:
// - упал файл не из списка — ошибка: сломали то, что работало;
// - прошёл файл из списка — тоже ошибка: его пора из списка убрать;
// - в списке файл, которого нет, — ошибка.
// Каждый файл идёт отдельным процессом с пределом времени: зависший не держит остальные.
//
// node tools/portable-tests.mjs [--report] — с --report только печатает отказы.

import { spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { isMain } from "../console-core/platform/is-main.mjs";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TIMEOUT_MS = 180_000;
export const SANDBOX = "./tests/helpers/sandbox.mjs";

/** Что не так: results — Map(файл -> прошёл ли), known — список известных отказов. */
export function compare(results, known) {
  const problems = [];
  for (const [file, ok] of results) {
    if (!ok && !known.includes(file)) problems.push(`упал и не в списке: ${file}`);
    if (ok && known.includes(file)) problems.push(`теперь проходит — уберите из списка: ${file}`);
  }
  for (const file of known) if (!results.has(file)) problems.push(`в списке, но такого теста нет: ${file}`);
  return problems;
}

/** Сколько тестов файла пропущено: «ok» без этого не значит, что проверка исполнилась. */
export function skippedCount(output) {
  return Number(/^(?:#|ℹ) skipped (\d+)\s*$/m.exec(String(output))?.[1] ?? 0);
}

/**
 * Отказы файла для журнала прогона: блоки «not ok» целиком — по обрезанной ошибке причины не видно. Блоков нет
 * (файл упал сам или снят по сроку) — конец вывода: на чём он встал.
 */
export function failureText(output, limit = 200) {
  const blocks = [...String(output).matchAll(/^[ ]*not ok [^]*?^[ ]*\.\.\.[ ]*\r?$/gm)].map((found) => found[0]);
  const rest = String(output).split("\n").filter((line) => /предел времени|\[sandbox\]/.test(line));
  const lines = (blocks.length ? [...blocks, ...rest].join("\n") : String(output).trimEnd()).split("\n");
  if (!blocks.length) return [...(lines.length > limit ? [`… пропущено строк: ${lines.length - limit}`] : []), ...lines.slice(-limit)].join("\n");
  return [...lines.slice(0, limit), ...(lines.length > limit ? [`… ещё строк: ${lines.length - limit}`] : [])].join("\n");
}

export function knownFailures(platform = process.platform) {
  const list = JSON.parse(readFileSync(join(ROOT, "tools", "portable-known-failures.json"), "utf8"))[platform];
  if (!Array.isArray(list)) throw new Error(`нет списка известных отказов для ${platform}`);
  return list;
}

function runFile(file) {
  return new Promise((done) => {
    // Своя группа процессов: по таймеру снимается и то, что запустил сам тест.
    // Песочница тестов (tests/helpers/sandbox.mjs) — до загрузки теста, как в шаге Windows.
    const child = spawn(process.execPath, ["--import", SANDBOX, "--test", join("tests", file)], { windowsHide: true, cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    let output = "";
    let timedOut = false;
    const add = (chunk) => { output = (output + chunk).slice(-20_000); };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    const killAll = () => { try { if (process.platform === "win32") child.kill("SIGKILL"); else process.kill(-child.pid, "SIGKILL"); } catch { /* уже нет */ } };
    const timer = setTimeout(() => { timedOut = true; killAll(); }, TIMEOUT_MS);
    child.once("error", (error) => add(String(error)));
    child.once("close", (code) => {
      clearTimeout(timer);
      killAll();
      done({ ok: code === 0 && !timedOut, output: timedOut ? `${output}\nпредел времени ${TIMEOUT_MS / 1000} с` : output });
    });
  });
}

async function main() {
  const report = process.argv.includes("--report");
  const known = knownFailures();
  const results = new Map();
  for (const file of readdirSync(join(ROOT, "tests")).filter((name) => name.endsWith(".mjs")).sort()) {
    const startedAt = Date.now();
    const { ok, output } = await runFile(file);
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    results.set(file, ok);
    const skipped = skippedCount(output);
    console.log(`${ok ? "ok    " : "ОТКАЗ "} ${file} — ${seconds} с${skipped ? ` (пропущено тестов: ${skipped})` : ""}`);
    if (!ok && (report || !known.includes(file))) console.log(failureText(output).replace(/^/gm, "         "));
  }
  const failed = [...results.values()].filter((ok) => !ok).length;
  console.log(`\nфайлов ${results.size}, отказов ${failed}, в списке известных ${known.length}`);
  const problems = compare(results, known);
  for (const problem of problems) console.log(problem);
  if (problems.length && !report) process.exit(1);
}

if (isMain(import.meta.url)) await main();
