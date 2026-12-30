// Процессы агента и их уборка после остановки (docs/АРХИТЕКТУРА.md, «Процессы агента и их
// уборка»): прогон тестов, скрипт, сервер, поднятые агентом, не переживают агента.
//
// Почему не по дереву. Ребёнок, чей родитель вышел, переходит к init (Linux, macOS) или
// остаётся без родителя (Windows) — обход «родитель → дети» его больше не находит, и он
// грузит процессор до перезагрузки. Поэтому принадлежность — признаком, который переживает
// смену родителя:
//   - метка окружения LIVER_AGENT_ID=<агент> (agent-owner.json): её ставит лаунчер, дети
//     наследуют; по ней убирают Linux и macOS (platform/agent-processes.mjs);
//   - задание Windows (Job Object, panel/agent-job.ps1): в него входит лаунчер, и каждый его
//     потомок входит сам, если не попросил выйти; по нему убирает Windows.
// Уборка вежливая: сначала просьба (SIGTERM; на Windows — закрыть окно), через graceMs —
// принудительно. Службы самой панели (agent-owner.json, panelProcesses) и всё под ними не
// трогаются никогда: агент, поднявший панель из своей сессии, отдал им свою метку.
//
// Кого убрали — в журнал и в runtime/reaped/<агент>.json (последняя уборка): по нему
// сообщение после паузы агентов называет оборванные команды (agent-pause.mjs).
//
// Команда для Windows: node console-core/agent-reap.mjs job --input <файл> --json-out <файл>
// [--now] — лаунчер при выходе (вежливо, с отсрочкой) и остановка агента супервизором
// (Stop-AgentTree, --now — сразу принудительно).

import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { maskSecrets } from "./agent-status.mjs";
import { readJsonOptional, readJsonRequired, writeFileAtomic } from "./fsutil.mjs";
import { consoleHome } from "./paths.mjs";
import { listMarkedProcesses, systemOps } from "./platform/agent-processes.mjs";
import { isMain } from "./platform/is-main.mjs";
import { parseWindowsSnapshot } from "./platform/process-memory.mjs";
import { ancestorsIn } from "./platform/processes.mjs";

const OWNER = readJsonRequired(fileURLToPath(new URL("./agent-owner.json", import.meta.url)));
export const AGENT_MARKER = OWNER.marker;
export const REAP_GRACE_MS = OWNER.graceMs;
const PANEL = OWNER.panelProcesses.map((source) => new RegExp(source, "i"));
// id агента реестра (ids.mjs) или имя каталога секретаря с приставкой: двоеточия в id нет,
// так что секретарь и агент с одним именем не совпадут.
const MARKER_RE = /^(secretary:)?[A-Za-z0-9._-]{1,64}$/;

/** Служба самой панели (её не трогают): супервизор, сервер, демоны, окно Liver, установщик. */
export const isPanelProcess = (command) => PANEL.some((re) => re.test(String(command ?? "")));
export const validMarker = (value) => MARKER_RE.test(String(value ?? ""));

/** Значение метки агента: id; у секретаря — «secretary:<каталог>». Негодное — исключение. */
export function agentMarker({ kind, id }) {
  const value = kind === "secretary" ? `secretary:${id}` : String(id ?? "");
  if (!validMarker(value)) throw new Error(`agent marker: bad id ${JSON.stringify(String(id ?? "").slice(0, 80))}`);
  return value;
}

/**
 * Кого убрать. processes — [{pid, ppid, command}], owned(p) — принадлежит ли агенту (метка,
 * участие в задании). keep — не трогать никогда (сам уборщик и его предки). roots — корни
 * агента (его лаунчер): цепочка родителей, дошедшая до корня, — агента, даже если выше стоит
 * служба панели. Процесс под службой панели (или сама служба) — в spared: агент поднял панель.
 */
export function selectReapTargets(processes, { owned, keep = [], roots = [] }) {
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const keepSet = new Set(keep.map(Number));
  const rootSet = new Set(roots.map(Number));
  const underPanel = (p) => {
    const seen = new Set();
    for (let cur = p; cur && !seen.has(cur.pid) && seen.size < 64; cur = byPid.get(cur.ppid)) {
      seen.add(cur.pid);
      if (cur !== p && rootSet.has(cur.pid)) return false;
      if (isPanelProcess(cur.command)) return true;
    }
    return false;
  };
  const targets = [];
  const spared = [];
  for (const p of processes) {
    if (keepSet.has(p.pid) || rootSet.has(p.pid) || !owned(p)) continue;
    (underPanel(p) ? spared : targets).push(p);
  }
  return { targets, spared };
}

/** Команда для человека: секреты замаскированы, одной строкой, не длиннее max. */
export function displayCommand(command, max = 160) {
  const text = maskSecrets(String(command ?? "")).replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Остановить процессы: всем — просьба, ждать до graceMs (пока жив хоть один из попрошенных),
 * оставшихся — принудительно. Результат: [{pid, command, forced}] — тех, кто был жив.
 */
export async function stopProcesses(targets, { ops = systemOps(), graceMs = REAP_GRACE_MS, stepMs = 100, wait = sleep, ask = true } = {}) {
  const live = targets.filter((p) => ops.alive(p.pid));
  // ask: false — без просьбы, сразу принудительно (остановка агента супервизором, Stop-AgentTree).
  const asked = ask ? live.filter((p) => ops.polite(p.pid)) : [];
  for (let waited = 0; waited < graceMs && asked.some((p) => ops.alive(p.pid)); waited += stepMs) await wait(stepMs);
  const result = [];
  for (const p of live) {
    const forced = ops.alive(p.pid);
    if (forced) ops.force(p.pid);
    result.push({ pid: p.pid, command: displayCommand(p.command), forced });
  }
  return result;
}

const reapedFile = (marker, env) => join(consoleHome(env), "runtime", "reaped", `${String(marker).replace(":", "--")}.json`);

/** Последняя уборка агента: { at, killed: [{pid, command, forced}] } или null. */
export function readReaped(marker, env = process.env) {
  if (!validMarker(marker)) return null;
  try { return readJsonOptional(reapedFile(marker, env)); } catch { return null; }
}

function recordReaped(marker, killed, env, now) {
  if (!killed.length) return;
  try { writeFileAtomic(reapedFile(marker, env), `${JSON.stringify({ at: now.toISOString(), marker, killed: killed.slice(0, 50) })}\n`); }
  catch { /* запись для сообщения после паузы: без неё уборка всё равно сделана, а журнал сказал кого */ }
}

/**
 * Linux и macOS: убрать процессы с меткой агента. roots — живой лаунчер агента, если уборку
 * делает он сам; keep — уборщик (и его предки — добавляются сами). Возвращает {killed, spared}.
 */
export async function reapMarked(marker, { env = process.env, platform = process.platform, roots = [], keep = [process.pid], list = listMarkedProcesses,
  ops = systemOps(platform), graceMs = REAP_GRACE_MS, now = () => new Date(), log = () => {} } = {}) {
  if (!validMarker(marker)) return { killed: [], spared: [] };
  const processes = list(AGENT_MARKER, { platform });
  const table = new Map(processes.map((p) => [p.pid, p.ppid]));
  const ancestors = keep.flatMap((pid) => ancestorsIn(table, Number(pid)));
  const { targets, spared } = selectReapTargets(processes, { owned: (p) => p.marker === marker, keep: [...keep, ...ancestors], roots });
  const killed = await stopProcesses(targets, { ops, graceMs });
  if (killed.length) log(`${marker}: убраны оставшиеся процессы агента: ${killed.map((k) => `${k.pid}${k.forced ? "!" : ""} ${k.command}`).join("; ")}`);
  recordReaped(marker, killed, env, now());
  return { killed, spared: spared.map((p) => p.pid) };
}

/**
 * Windows: убрать участников задания агента. members — номера процессов задания, snapshot —
 * вывод LiverProcessSnapshot (номер, родитель, команда всех процессов), self — лаунчер.
 */
export async function reapJob({ marker, members, snapshot, self }, { env = process.env, ops = systemOps("win32"), graceMs = REAP_GRACE_MS, ask = true, now = () => new Date() } = {}) {
  const { rows } = parseWindowsSnapshot(snapshot);
  const inJob = new Set(members.map(Number));
  const table = new Map(rows.map((r) => [r.pid, r.ppid]));
  const keep = [Number(self), ...ancestorsIn(table, Number(self))];
  const { targets, spared } = selectReapTargets(rows, { owned: (p) => inJob.has(p.pid), keep, roots: [Number(self)] });
  const killed = await stopProcesses(targets, { ops, graceMs, ask });
  if (validMarker(marker)) recordReaped(marker, killed, env, now());
  return { killed, spared: spared.map((p) => p.pid) };
}

if (isMain(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  const arg = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : null; };
  const out = arg("--json-out");
  const emit = (value) => {
    const text = `${JSON.stringify(value)}\n`;
    if (out) writeFileAtomic(out, text); else process.stdout.write(text);
  };
  try {
    if (command !== "job" || !arg("--input")) throw new Error("usage: node console-core/agent-reap.mjs job --input <file> [--json-out <file>]");
    emit(await reapJob(readJsonRequired(arg("--input")), rest.includes("--now") ? { ask: false, graceMs: 0 } : {}));
  } catch (error) {
    emit({ error: String(error?.message ?? error) });
    process.exitCode = 1;
  }
}
