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
// принудительно. Службы самой панели (agent-owner.json, panelProcesses), другие агенты, которых
// они запустили, и всё под ними не трогаются никогда: агент, поднявший панель из своей сессии,
// отдал ей свою метку и своё задание.
//
// Кого убрали — в журнал и в runtime/reaped/<агент>.json (последняя уборка): по нему
// сообщение после паузы агентов называет оборванные команды (agent-pause.mjs). Одну остановку
// записывают двое — лаунчер и супервизор: записи складываются (recordReaped).
//
// Остановка агента супервизором (stopGroups) снимает сразу только сам процесс агента и его живое
// дерево. Остальные участники задания — программы, чья запускалка вышла: среди них редактор или
// браузер, открытые владельцу, — получают просьбу и отсрочку, как при выходе лаунчера.
//
// Команды для Windows: node console-core/agent-reap.mjs <команда> --input <файл> --json-out <файл>
//   job    — лаунчер при выходе: {marker, members, jobs, snapshot, self} (panel/agent-job.ps1);
//   groups — остановка агентов супервизором, одним вызовом на всех: {snapshot, keep, groups}
//            (Stop-AgentTrees в panel/agent-quit.ps1).

import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { maskSecrets } from "./agent-status.mjs";
import { withFileLock } from "./file-lock.mjs";
import { readJsonOptional, readJsonRequired, writeFileAtomic } from "./fsutil.mjs";
import { consoleHome } from "./paths.mjs";
import { listMarkedProcesses, systemOps } from "./platform/agent-processes.mjs";
import { isMain } from "./platform/is-main.mjs";
import { parseWindowsSnapshot } from "./platform/process-memory.mjs";
import { takeSnapshotOnce } from "./platform/process-tree.mjs";
import { descendants, indexSnapshot, pidAlive } from "./platform/processes.mjs";
import { ancestorsOf, parseNestedJobs, selectReapTargets } from "./reap-targets.mjs";

export { isPanelProcess, selectReapTargets } from "./reap-targets.mjs";

const OWNER = readJsonRequired(fileURLToPath(new URL("./agent-owner.json", import.meta.url)));
export const AGENT_MARKER = OWNER.marker;
export const REAP_GRACE_MS = OWNER.graceMs;
/** Дольше замок агента держит не уборка за ним: предел с запасом. У PowerShell — Get-AgentLockWaitSeconds. */
export const LOCK_WAIT_MS = OWNER.cleanupLimitMs + OWNER.cleanupMarginMs;
// id агента реестра (ids.mjs) или имя каталога секретаря с приставкой: двоеточия в id нет,
// так что секретарь и агент с одним именем не совпадут.
const MARKER_RE = /^(secretary:)?[A-Za-z0-9._-]{1,64}$/;

export const validMarker = (value) => MARKER_RE.test(String(value ?? ""));

/** Значение метки агента: id; у секретаря — «secretary:<каталог>». Негодное — исключение. */
export function agentMarker({ kind, id }) {
  const value = kind === "secretary" ? `secretary:${id}` : String(id ?? "");
  if (!validMarker(value)) throw new Error(`agent marker: bad id ${JSON.stringify(String(id ?? "").slice(0, 80))}`);
  return value;
}

/** Команда для человека: секреты замаскированы, одной строкой, не длиннее max. */
export function displayCommand(command, max = 160) {
  const text = maskSecrets(String(command ?? "")).replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Тот ли это ещё процесс: снимок просьбы взят другой программой раньше, и номер вышедшего мог достаться
 * чужому. recheck — свежий снимок (строки); нет его или не вышел — верим прежнему.
 */
async function sameProcesses(rows, recheck) {
  let fresh = null;
  try { fresh = await recheck?.(); } catch { /* снимок не вышел: остаётся тот, что в просьбе */ }
  if (!fresh) return () => true;
  const created = new Map(fresh.map((row) => [row.pid, row.created]));
  const before = new Map(rows.map((row) => [row.pid, row.created]));
  return (pid) => created.has(pid) && created.get(pid) === before.get(pid);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Остановить процессы: всем — просьба, ждать до graceMs (пока жив хоть один из попрошенных),
 * оставшихся — принудительно. Результат: [{pid, command, forced}] — тех, кто был жив.
 */
export async function stopProcesses(targets, { ops = systemOps(), graceMs = REAP_GRACE_MS, stepMs = 100, wait = sleep } = {}) {
  const live = targets.filter((p) => ops.alive(p.pid));
  const answers = await Promise.all(live.map((p) => ops.polite(p.pid)));
  // Вышедший из ожидания не возвращается: его номер мог достаться другой программе.
  const left = new Set(live);
  const drop = () => { for (const p of left) if (!ops.alive(p.pid)) left.delete(p); };
  drop();
  const asked = live.filter((_, i) => answers[i]);
  for (let waited = 0; waited < graceMs && asked.some((p) => left.has(p)); waited += stepMs) { await wait(stepMs); drop(); }
  for (const p of left) ops.force(p.pid);
  return live.map((p) => ({ pid: p.pid, command: displayCommand(p.command), forced: left.has(p) }));
}

const reapedFile = (marker, env) => join(consoleHome(env), "runtime", "reaped", `${String(marker).replace(":", "--")}.json`);

/** Записи одной остановки разделяет не больше этого: отсрочка и срок самой уборки — секунды. */
const SAME_STOP_MS = 60_000;
/** Сколько убранных помнить. */
const KEEP_KILLED = 50;

/** Последняя уборка агента: { at, killed: [{pid, command, forced, at}] } или null. */
export function readReaped(marker, env = process.env) {
  if (!validMarker(marker)) return null;
  try { return readJsonOptional(reapedFile(marker, env)); } catch { return null; }
}

function recordReaped(marker, killed, env, now) {
  if (!killed.length || !validMarker(marker)) return;
  const file = reapedFile(marker, env);
  const at = now.toISOString();
  try {
    withFileLock(`${file}.lock`, () => {
      const same = (k) => killed.some((one) => one.pid === k.pid && one.command === k.command);
      const earlier = (readReaped(marker, env)?.killed ?? []).filter((k) => now - Date.parse(k.at) <= SAME_STOP_MS && !same(k));
      writeFileAtomic(file, `${JSON.stringify({ at, marker, killed: [...earlier, ...killed.map((k) => ({ ...k, at }))].slice(-KEEP_KILLED) })}\n`);
    }, { timeoutMs: 2_000, alive: pidAlive });
  } catch { /* запись для сообщения после паузы: без неё уборка всё равно сделана, а журнал сказал кого */ }
}

/**
 * Linux и macOS: убрать процессы с меткой агента. roots — живой лаунчер агента, если уборку
 * делает он сам; keep — уборщик (и его предки — добавляются сами). Возвращает {killed, spared}.
 */
export async function reapMarked(marker, { env = process.env, platform = process.platform, roots = [], keep = [process.pid], list = listMarkedProcesses,
  ops = systemOps(platform), graceMs = REAP_GRACE_MS, now = () => new Date(), log = () => {} } = {}) {
  if (!validMarker(marker)) return { killed: [], spared: [] };
  const processes = list(AGENT_MARKER, { platform });
  const ancestors = keep.flatMap((pid) => ancestorsOf(processes, Number(pid)));
  const { targets, spared } = selectReapTargets(processes, { owned: (p) => p.marker === marker, keep: [...keep, ...ancestors], roots });
  const killed = await stopProcesses(targets, { ops, graceMs });
  if (killed.length) log(`${marker}: убраны оставшиеся процессы агента: ${killed.map((k) => `${k.pid}${k.forced ? "!" : ""} ${k.command}`).join("; ")}`);
  recordReaped(marker, killed, env, now());
  return { killed, spared: spared.map((p) => p.pid) };
}

/**
 * Windows: убрать участников задания агента. members — номера процессов задания, snapshot —
 * вывод LiverProcessSnapshot (номер, родитель, команда всех процессов), self — лаунчер, jobs —
 * задания других лаунчеров внутри этого (LiverAgentJob.NestedJobs). recheck — sameProcesses.
 */
export async function reapJob({ marker, members, snapshot, self, jobs }, { env = process.env, ops = systemOps("win32"), graceMs = REAP_GRACE_MS, recheck = null, now = () => new Date() } = {}) {
  const { rows } = parseWindowsSnapshot(snapshot);
  const inJob = new Set(members.map(Number));
  const keep = [Number(self), ...ancestorsOf(rows, Number(self))];
  const { targets, spared } = selectReapTargets(rows, { owned: (p) => inJob.has(p.pid), keep, roots: [Number(self)], launchers: true, jobs: parseNestedJobs(jobs) });
  const same = targets.length ? await sameProcesses(rows, recheck) : null;
  const killed = await stopProcesses(targets.filter((p) => same(p.pid)), { ops, graceMs });
  recordReaped(marker, killed, env, now());
  return { killed, spared: spared.map((p) => p.pid) };
}

/**
 * Windows: снять агентов — всех одним вызовом. rows — один снимок процессов на всех; группа:
 *   root — процесс агента: он и его живое дерево снимаются сразу;
 *   members, jobs — участники задания лаунчера launcher и задания внутри него (как у reapJob);
 *     задания нет — launcher равен root, members — его дерево по снимку;
 *   marker — метка агента для записи убранных.
 * Остальные участники (их родитель вышел) — просьба всем сразу, одна отсрочка на всех, затем
 * принудительно: лаунчер их добьёт не всегда — сирота, унаследовавший его stderr, держит и его, и
 * замок. Сам лаунчер не снимается, пока не назван корнем: увидев выход агента, он выходит сам.
 * keep — кого не трогать никогда (супервизор); recheck — sameProcesses. → [{ root, killed, spared }]: killed — попрошенные;
 * дерево агента в запись не идёт, его работу пауза агентов назвала до остановки (rememberAgent).
 */
export async function stopGroups(groups, rows, { env = process.env, ops = systemOps("win32"), graceMs = REAP_GRACE_MS, keep = [], recheck = null, now = () => new Date() } = {}) {
  const index = indexSnapshot(rows);
  const plans = groups.map((group) => {
    const root = Number(group.root);
    const launcher = Number(group.launcher);
    const inJob = new Set((group.members ?? []).map(Number));
    const { targets, spared } = selectReapTargets(rows, {
      owned: (p) => inJob.has(p.pid), keep: [...keep, launcher, ...ancestorsOf(rows, launcher)], roots: [launcher], launchers: true, jobs: parseNestedJobs(group.jobs),
    });
    const tree = new Set([...descendants(index, root)].map((p) => p.pid));
    return { marker: group.marker, root, tree: targets.filter((p) => tree.has(p.pid)), rest: targets.filter((p) => p.pid !== root && !tree.has(p.pid)), spared: spared.map((p) => p.pid) };
  });
  const same = await sameProcesses(rows, recheck);
  // Сначала корни: живой агент поднял бы снятое заново.
  for (const plan of plans) if (index.byPid.has(plan.root) && !keep.map(Number).includes(plan.root) && same(plan.root)) ops.force(plan.root);
  for (const plan of plans) for (const p of plan.tree) if (same(p.pid)) ops.force(p.pid);
  const asked = plans.flatMap((plan) => plan.rest).filter((p) => same(p.pid));
  const rest = await stopProcesses([...new Map(asked.map((p) => [p.pid, p])).values()], { ops, graceMs });
  return plans.map(({ marker, root, rest: own, spared }) => {
    const killed = rest.filter((k) => own.some((p) => p.pid === k.pid));
    recordReaped(marker, killed, env, now());
    return { root, killed, spared };
  });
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
    if (!["job", "groups"].includes(command) || !arg("--input")) throw new Error("usage: node console-core/agent-reap.mjs job|groups --input <file> [--json-out <file>]");
    const request = readJsonRequired(arg("--input"));
    const recheck = () => takeSnapshotOnce();
    if (command === "job") emit(await reapJob(request, { recheck }));
    else emit({ groups: await stopGroups(request.groups, parseWindowsSnapshot(request.snapshot).rows, { keep: request.keep, recheck }) });
  } catch (error) {
    emit({ error: String(error?.message ?? error) });
    process.exitCode = 1;
  }
}
