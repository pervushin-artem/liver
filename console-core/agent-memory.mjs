// Память агентов по снимку процессов (console-core/platform/process-memory.mjs): кому какой
// процесс принадлежит и сколько это стоит. Чистые функции от данных — тест без живой машины.
//
// Агент — не один процесс: лаунчер, console-хост, claude или мост Codex с app-server, их
// MCP-серверы (плагин Telegram под bun, «компьютер»), оболочки и инструменты, которые они
// подняли. Корни дерева называет супервизор (rootPids в статусе флота): только он знает,
// какой лаунчер чей. Отсюда — все потомки корней по одному снимку «pid → ppid».
//
// Номер процесса система выдаёт заново, поэтому родство сверяется временем старта:
// - корень, поднятый ПОСЛЕ того, как супервизор записал статус, — уже другой процесс с тем же
//   номером (свой новый корень супервизор назовёт в следующем статусе);
// - ребёнок старше своего «родителя» — сирота, чей родитель умер, а номер достался новому
//   процессу (на Windows ppid сироты не меняется). Его в дерево не берём.
// Дерево одного агента не заходит в корень другого: так общий предок (tmux, служба) не
// приписывает агенту чужой флот, а процесс не считается дважды.

import { maskSecrets } from "./agent-status.mjs";

const MB = 1024 * 1024;
/** Запас на округление времени: статус пишется с миллисекундами, ps — с секундами. */
const START_SLACK_MS = 2000;

/** Строки снимка → указатели: первый из повторённых номеров побеждает (второй — другой процесс или повтор). */
export function indexSnapshot(rows) {
  const byPid = new Map();
  for (const row of rows ?? []) {
    if (!Number.isSafeInteger(row?.pid) || row.pid <= 0 || byPid.has(row.pid)) continue;
    byPid.set(row.pid, row);
  }
  const children = new Map();
  for (const row of byPid.values()) {
    if (row.ppid === row.pid) continue;
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  return { byPid, children };
}

const known = (t) => Number.isFinite(t);

/** Корни агента, которые и сейчас его: есть в снимке и стартовали не позже записи статуса. */
function liveRoots(index, agent, writtenAt) {
  const pids = Array.isArray(agent.rootPids) && agent.rootPids.length ? agent.rootPids : [agent.pid];
  return [...new Set(pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0))].filter((pid) => {
    const row = index.byPid.get(pid);
    return row && !(agent.checkStart !== false && known(writtenAt) && known(row.created) && row.created > writtenAt + START_SLACK_MS);
  });
}

/**
 * Деревья процессов: owners — [{ id, pid, rootPids }] в порядке старшинства (агенты, затем
 * общие службы вроде сервера моделей). Процесс достаётся первому, чьё дерево до него дошло.
 * Корни агентов (stopAt: true) — границы: чужое дерево в них не заходит.
 * @returns {Map<string, number[]>} id → номера процессов дерева, корни первыми.
 */
export function ownerTrees(index, owners, { writtenAt = null } = {}) {
  const written = writtenAt == null ? NaN : Date.parse(writtenAt);
  const rootsOf = new Map(owners.map((o) => [o.id, liveRoots(index, o, written)]));
  const borders = new Set(owners.filter((o) => o.stopAt !== false).flatMap((o) => rootsOf.get(o.id)));
  const claimed = new Set();
  const trees = new Map();
  for (const owner of owners) {
    const tree = [];
    const queue = rootsOf.get(owner.id).filter((pid) => !claimed.has(pid));
    for (const pid of queue) claimed.add(pid);
    for (let i = 0; i < queue.length; i++) {
      const parent = index.byPid.get(queue[i]);
      tree.push(parent.pid);
      for (const child of index.children.get(parent.pid) ?? []) {
        if (claimed.has(child.pid) || borders.has(child.pid)) continue;
        if (known(child.created) && known(parent.created) && child.created < parent.created) continue; // сирота с чужим «родителем»
        claimed.add(child.pid);
        queue.push(child.pid);
      }
    }
    trees.set(owner.id, tree);
  }
  return trees;
}

// Секреты в командной строке не показываются: известные виды (maskSecrets — токен бота, ключи
// API, JWT) и значение флага, названного как секрет (--token X, --api-key=X, /password X).
const SECRET_FLAG = /((?:--?|\/)[A-Za-z_-]{0,32}(?:token|key|secret|password|passwd|pass|auth|credentials?)(?:=|\s+))("[^"]*"|'[^']*'|\S+)/gi;
// И переменная окружения в команде (API_KEY=…, TOKEN=…) и пароль в адресе (user:pass@host).
const SECRET_ENV = /(\b[A-Z0-9_]{0,32}(?:TOKEN|KEY|SECRET|PASSWORD)[A-Z0-9_]{0,32}=)("[^"]*"|'[^']*'|\S+)/g;
const URL_PASSWORD = /(\/\/[^\s:/@]{1,64}:)[^\s@/]{1,256}@/g;
const COMMAND_MAX = 600;

/** Командная строка для страницы: без секретов и не длиннее COMMAND_MAX. */
export function redactCommand(command) {
  // Сначала обрезка: командную строку пишет недоверенный агент, и проверки по 32 тысячам
  // знаков на каждом опросе стоили бы серверу заметно.
  const text = maskSecrets(String(command ?? "").slice(0, COMMAND_MAX * 2)).replace(SECRET_FLAG, "$1•••").replace(SECRET_ENV, "$1•••").replace(URL_PASSWORD, "$1•••@");
  return text.length > COMMAND_MAX ? `${text.slice(0, COMMAND_MAX)}…` : text;
}

const toMb = (bytes) => Math.round((bytes / MB) * 10) / 10;

/** Дерево → { bytes, mb, processes: [{pid, name, mb, command}] по убыванию памяти }. measured — Map(pid → {bytes, command}). */
export function treeView(index, tree, measured) {
  let total = 0;
  const processes = tree.map((pid) => {
    const m = measured.get(pid);
    const bytes = Number.isFinite(m?.bytes) && m.bytes > 0 ? m.bytes : 0;
    total += bytes;
    return { pid, name: String(index.byPid.get(pid)?.name ?? ""), bytes, command: redactCommand(m?.command ?? index.byPid.get(pid)?.command ?? "") };
  });
  processes.sort((a, b) => b.bytes - a.bytes || a.pid - b.pid);
  return { bytes: total, mb: toMb(total), processes: processes.map(({ bytes, ...p }) => ({ ...p, mb: toMb(bytes) })) };
}

/**
 * Отчёт о памяти для панели. snapshot — take() платформы; agents — статус флота (key, pid,
 * rootPids); shared — общие службы [{ id, pid }]; machine — { totalBytes, freeBytes }.
 */
export async function memoryReport({ snapshot, agents, shared = [], writtenAt = null, machine = null, now = Date.now() }) {
  const index = indexSnapshot(snapshot.rows);
  const owners = [
    ...agents.map((a) => ({ id: `agent:${a.key}`, pid: a.pid, rootPids: a.rootPids })),
    // Общая служба — не граница: сервер моделей, которого поднял агент, — часть его дерева.
    // Её номер прочитан только что, не из статуса флота, — время старта со статусом не сверяется.
    ...shared.map((s) => ({ id: `shared:${s.id}`, pid: s.pid, stopAt: false, checkStart: false })),
  ];
  const trees = ownerTrees(index, owners, { writtenAt });
  const measured = await snapshot.measure([...trees.values()].flat());
  const view = (id) => treeView(index, trees.get(id) ?? [], measured);
  const strip = ({ bytes, ...rest }) => rest;
  const views = agents.map((a) => ({ key: a.key, ...view(`agent:${a.key}`) }));
  const list = views.map(strip);
  const sharedList = shared.map((s) => strip({ id: s.id, ...view(`shared:${s.id}`) })).filter((s) => s.processes.length);
  return {
    at: new Date(now).toISOString(), metric: snapshot.metric, costMs: snapshot.costMs ?? null,
    totalMb: toMb(views.reduce((sum, a) => sum + a.bytes, 0)),
    machine: machine && Number.isFinite(machine.totalBytes) ? { totalMb: Math.round(machine.totalBytes / MB), freeMb: Number.isFinite(machine.freeBytes) ? Math.round(machine.freeBytes / MB) : null } : null,
    agents: list, shared: sharedList,
  };
}
