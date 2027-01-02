// Дела самой панели — перезапуск, обновление, выбор окна, — начатые без её страницы: из Telegram
// (telegram-liver.mjs, liver-ask.mjs). Просьба идёт обычной очередью команд службы: действие liver,
// значение «дело:номер:движок:агент», у обновления ещё «:правка» — та, что назвали владельцу. Служба отвечает сразу, а дело делает отдельный процесс с её правами
// (web-panel/liver-job.mjs): перезапуск меняет и саму службу, и сервер.
//
// Ход дела — runtime/liver-jobs/<номер>.json, пишет его только этот процесс:
//   { kind, agent, pid, at, state: "running" | "done", ok, text, data, reported }
// reported — владельцу уже сказано. Номер одноразовый: второй процесс с ним ничего не делает.
import { spawn } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ENGINES } from "./engines.mjs";
import { readJsonOrDefault, writeFileAtomic } from "./fsutil.mjs";
import { ID_MAX_LENGTH } from "./id-rules.mjs";
import { consoleHome } from "./paths.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке
import { nodeChildEnv } from "./platform/programs.mjs";

/** check — узнать то, что быстро не узнать: новую версию и готовность нового окна; ничего не меняет. */
const KINDS = ["check", "restart", "update", "winnew", "winold"];
const ID = "[A-Za-z0-9_-]{16}";
// Заглавные и «_» бывают у имён папок Codex старой схемы (folderNameIssue, id-rules.mjs).
const VALUE_RE = new RegExp(`^(${KINDS.join("|")}):(${ID}):(${ENGINES.join("|")}):([A-Za-z0-9_][A-Za-z0-9_-]{0,${ID_MAX_LENGTH - 1}})(?::([0-9a-f]{40}))?$`);
const OWN_FILE_RE = new RegExp(`^${ID}\\.json(?:\\.tmp-.+)?$`);
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "web-panel", "liver-job.mjs");
const KEEP_MS = 24 * 3600_000;

const jobsDir = (env) => join(consoleHome(env), "runtime", "liver-jobs");
const jobFile = (env, id) => join(jobsDir(env), `${id}.json`);

/** Значение действия liver; target — «движок:id» агента, чьему владельцу сказать итог; commit — что ставить (update). */
export const liverJobValue = (kind, id, target, commit = "") => `${kind}:${id}:${target}${commit ? `:${commit}` : ""}`;

/** Разбор значения: { kind, id, agent: { engine, id }, commit } или null. */
export function parseLiverJob(value) {
  const match = VALUE_RE.exec(String(value ?? ""));
  if (!match || (match[1] === "update") !== Boolean(match[5])) return null;
  return { kind: match[1], id: match[2], agent: { engine: match[3], id: match[4] }, commit: match[5] ?? "" };
}

/** Убрать записи старше KEEP_MS: только свои файлы; папка — ссылка — не наша, в ней не удаляют. */
function sweepJobs(dir, now) {
  if (!lstatSync(dir).isDirectory()) return;
  for (const name of readdirSync(dir)) {
    if (!OWN_FILE_RE.test(name)) continue;
    const file = join(dir, name);
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (info?.isFile() && now - info.mtimeMs > KEEP_MS) rmSync(file, { force: true });
  }
}

/** Взять дело себе: false — этот номер уже брали. */
export function claimLiverJob(env, job, { now = Date.now() } = {}) {
  const dir = jobsDir(env);
  mkdirSync(dir, { recursive: true });
  sweepJobs(dir, now);
  const record = { kind: job.kind, agent: job.agent, pid: process.pid, at: new Date(now).toISOString(), state: "running" };
  try { writeFileSync(jobFile(env, job.id), JSON.stringify(record), { flag: "wx" }); return true; } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
}

export const readLiverJob = (env, id) => readJsonOrDefault(jobFile(env, id), null);
export const updateLiverJob = (env, id, changes) => writeFileAtomic(jobFile(env, id), JSON.stringify({ ...readLiverJob(env, id), ...changes }));

/** Служба: начать дело отдельным процессом, не дожидаясь его. Негодное значение отсекла validateCommand. */
export function startLiverJob(env, value, { spawnImpl = spawn } = {}) {
  return new Promise((done, fail) => {
    const child = spawnImpl(process.execPath, [SCRIPT, value], { detached: true, stdio: "ignore", windowsHide: true, env: nodeChildEnv(env) });
    child.once("error", fail).once("spawn", () => { child.unref(); done(); });
  });
}
