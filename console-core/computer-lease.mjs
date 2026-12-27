// Один компьютер на всех агентов (просьба владельца 27.12.2026: «если ПК управляется
// агентом, любой другой агент должен узнать это, когда берётся за управление, и при
// необходимости написать тому напрямую, что он делает и надолго ли, — чтобы несколько
// агентов не воевали за компьютер одновременно»).
//
// Аренда компьютера — общая для всех движков: её берут claude-router/chat-mcp.mjs (личка
// владельца в режиме «сессия на чат»), claude-router/computer-mcp.mjs (общий режим Claude) и
// codex-bridge/computer-tools.mjs (Codex, DeepSeek) — все через createComputer
// (claude-router/computer.mjs), который зовёт acquire перед каждым действием.
//
// Где: <каталог консоли>/computer/lease.json — кто держит (agentId, имя, движок, since,
// lastActivity, task, pid процесса-держателя) и очередь ждущих (computer_wait). Каталог
// консоли закрыт файловым инструментам агентов Claude и песочнице Codex; пишут файл процессы
// панели (MCP-сервер компьютера, мост Codex), а не модель. ПРЕДЕЛ: все работают под одной
// учётной записью, и командой оболочки агент Claude файл переписать может — как и прочие
// файлы каталога консоли (docs/БЕЗОПАСНОСТЬ.md). Это договор между честными агентами, а не
// граница ОС: агент, который захочет, сотрёт чужую аренду.
//
// Атомарность: любое чтение-правка-запись — под замком lease.lock (O_EXCL, как
// withStoreLock в timers.mjs). Двое одновременно не выиграют: второй под замком увидит
// первого держателем.
//
// Освобождается: computer_done; владелец забрал управление (Ctrl+Esc или движение мыши);
// процесс-держатель умер (номер процесса не жив или аренда взята до загрузки машины);
// LEASE_IDLE_MS без действий. Тот же агент берёт снова без отказа. Освободилась — каждому
// ждущему панель пишет письмо тем же путём, что письма агентов (очередь получателя, спящего
// будит), с пометкой «[Панель]». Смерть держателя и простой замечает тот, кто посмотрит
// первым: сам держатель (таймер простоя), ждущие (опрос, пока стоят в очереди) или любой,
// кто берётся за компьютер.

import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { uptime } from "node:os";
import { join } from "node:path";

import { timerCommand } from "./agent-session.mjs";
import { loadConfig } from "./config.mjs";
import { knownEngine } from "./engines.mjs";
import { isLockContention, stripBom, writeFileAtomic } from "./fsutil.mjs";
import { FALLBACK, readLanguage, translator } from "./i18n.mjs";
import { projectClosed } from "./isolation.mjs";
import { configPath, consoleHome } from "./paths.mjs";
import { MAIL_TIMER_ID, adapters, pidAlive, requestStart, resolveAgent } from "./timers.mjs";

/** Сколько без действий аренда держится: дольше агент за экраном не думает. */
export const LEASE_IDLE_MS = 3 * 60_000;
/** Как часто ждущий проверяет, не умер ли держатель. */
export const LEASE_POLL_MS = 15_000;
export const TASK_MAX = 120;
const NAME_MAX = 40;
const LOCK_STALE_MS = 10_000;

export const leaseDir = (env = process.env) => join(consoleHome(env), "computer");
export const leaseFile = (env = process.env) => join(leaseDir(env), "lease.json");
const lockFile = (env) => join(leaseDir(env), "lease.lock");

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function withLeaseLock(env, fn, { timeoutMs = 5000 } = {}) {
  const lock = lockFile(env);
  mkdirSync(leaseDir(env), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = openSync(lock, "wx");
      writeFileSync(fd, JSON.stringify({ pid: process.pid }));
      closeSync(fd);
      break;
    } catch (error) {
      if (!isLockContention(error)) throw error;
      let holder = {};
      try { holder = JSON.parse(readFileSync(lock, "utf8")); } catch { /* пишется или исчез */ }
      let age = 0;
      try { age = Date.now() - statSync(lock).mtimeMs; } catch { /* исчез */ }
      if ((holder.pid && !pidAlive(holder.pid) && age > 200) || age > LOCK_STALE_MS) { rmSync(lock, { force: true }); continue; }
      if (Date.now() > deadline) throw new Error("computer lease lock timeout");
      sleepSync(15);
    }
  }
  try { return fn(); } finally { rmSync(lock, { force: true }); }
}

export function readLeaseFile(env = process.env) {
  try {
    const data = JSON.parse(stripBom(readFileSync(leaseFile(env), "utf8")));
    return { holder: data?.holder?.agentId ? data.holder : null, waiters: Array.isArray(data?.waiters) ? data.waiters.filter((w) => w?.agentId) : [] };
  } catch { return { holder: null, waiters: [] }; }
}

const writeLease = (env, data) => writeFileAtomic(leaseFile(env), JSON.stringify(data));

/** Почему аренда уже ничья: "dead" — держателя нет, "idle" — долго без действий; null — держится. */
export function staleReason(holder, { now = Date.now(), alive = pidAlive, bootedAt = Date.now() - uptime() * 1000, idleMs = LEASE_IDLE_MS } = {}) {
  if (!holder) return null;
  const since = Date.parse(holder.since);
  if (!alive(holder.pid) || (Number.isFinite(since) && since < bootedAt)) return "dead";
  const last = Date.parse(holder.lastActivity);
  if (!Number.isFinite(last) || now - last >= idleMs) return "idle";
  return null;
}

/** Задача держателя: одна строка, без управляющих знаков, до TASK_MAX. */
export function cleanTask(value) {
  const text = String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim();
  return text.length > TASK_MAX ? `${text.slice(0, TASK_MAX - 1)}…` : text;
}

function textsFor(env) {
  let lang = env.AGENT_CONSOLE_LANG;
  if (!lang) { try { lang = readLanguage(env); } catch { lang = null; } }
  return translator(lang || FALLBACK);
}

const clock = (iso) => { const d = new Date(iso); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
const engineLabel = (id) => knownEngine(id)?.label ?? String(id ?? "");

/** Письмо панели агенту: в его очередь, как письма коллег; спящего будит. */
export function deliverPanelNotice(agentId, text, { env = process.env, now = new Date() } = {}) {
  const to = resolveAgent(agentId, env);
  if (!to || !to.enabled || !to.stateDir) return false;
  const adapter = adapters[knownEngine(to.engine)?.harness ?? to.engine];
  if (!adapter) return false;
  const where = adapter.status(to, env, now);
  const event = {
    id: `computer-${now.getTime()}-${randomBytes(3).toString("hex")}`, agent: to.id, timerId: MAIL_TIMER_ID,
    title: textsFor(env)("computer.lease.notice_title"), prompt: text, scheduledFor: now.toISOString(), createdAt: now.toISOString(),
  };
  adapter.deliver(to, event, env);
  if (where.state === "sleeping") requestStart(to.id, env, now);
  return true;
}

/** Кто я: агент панели по окружению. Без id агента аренды нет (запуск не панелью). */
export function leaseSelf(env = process.env, pid = process.pid) {
  const agentId = String(env.AGENT_CONSOLE_AGENT_ID ?? "").trim();
  if (!agentId) return null;
  const known = (() => { try { return resolveAgent(agentId, env); } catch { return null; } })();
  const raw = String(known?.purpose ?? "").trim() || agentId;
  return {
    agentId, name: raw.length > NAME_MAX ? `${raw.slice(0, NAME_MAX - 1)}…` : raw,
    engine: known?.engine || String(env.AGENT_CONSOLE_ENGINE ?? "").trim() || "claude", project: known?.project ?? "", pid,
  };
}

/**
 * Аренда компьютера для процесса агента. self — { agentId, name, engine, project, pid }.
 * acquire({ task }) — взять или продлить (бросает Error с .busy и готовым текстом отказа);
 * release(reason) — отдать (done | owner | idle | exit); status(), wait() — тексты для агента.
 */
export function createLease({ env = process.env, self, now = Date.now, alive = pidAlive, notify = deliverPanelNotice, timers = { set: setTimeout, clear: clearTimeout, every: setInterval, stop: clearInterval }, idleMs = LEASE_IDLE_MS, pollMs = LEASE_POLL_MS, platform = process.platform } = {}) {
  const t = () => textsFor(env);
  const iso = () => new Date(now()).toISOString();
  const stale = (holder) => staleReason(holder, { now: now(), alive, idleMs });
  let idleTimer = null;
  let poll = null;

  function tell(waiters, holder, reason) {
    const tr = t();
    const text = tr(`computer.lease.freed_${reason}`, { name: holder.name, minutes: Math.round(idleMs / 60_000) });
    for (const w of waiters) {
      if (w.agentId === holder.agentId) continue;
      try { notify(w.agentId, `${text} ${tr("computer.lease.freed_tail")}`, { env, now: new Date(now()) }); } catch { /* письмо не дошло — ждущий спросит computer_status */ }
    }
  }

  /** Убрать мёртвую или простаивающую аренду и сказать ждущим. → была ли убрана. */
  function sweep() {
    const out = withLeaseLock(env, () => {
      const data = readLeaseFile(env);
      const reason = stale(data.holder);
      if (!reason) return null;
      writeLease(env, { holder: null, waiters: [] });
      return { holder: data.holder, waiters: data.waiters, reason };
    });
    if (out) tell(out.waiters, out.holder, out.reason);
    stopPollIfDone();
    return Boolean(out);
  }

  function armIdle() {
    if (idleTimer) timers.clear(idleTimer);
    idleTimer = timers.set(() => { idleTimer = null; try { sweep(); } catch { /* следующий посмотрит сам */ } }, idleMs + 1000);
    idleTimer?.unref?.();
  }

  function stopPollIfDone() {
    if (!poll) return;
    const mine = readLeaseFile(env).waiters.some((w) => w.agentId === self.agentId);
    if (!mine) { timers.stop(poll); poll = null; }
  }

  function askLine(holder) {
    const tr = t();
    let closed = false;
    try { closed = projectClosed(loadConfig(configPath(env)), self.project, holder.project); } catch { closed = false; }
    if (closed) return tr("computer.lease.ask_closed");
    return knownEngine(self.engine)?.timerCli
      ? tr("computer.lease.ask_cli", { command: timerCommand({ home: consoleHome(env), platform }), id: holder.agentId })
      : tr("computer.lease.ask_tool", { id: holder.agentId });
  }

  function holderParams(holder) {
    const tr = t();
    return {
      name: holder.name, engine: engineLabel(holder.engine), since: clock(holder.since),
      seconds: Math.max(0, Math.round((now() - Date.parse(holder.lastActivity)) / 1000)), task: holder.task || tr("computer.lease.no_task"),
    };
  }

  function queueLine(waiters) {
    const tr = t();
    return waiters.length ? tr("computer.lease.queue", { names: waiters.map((w) => `«${w.name}»`).join(", ") }) : tr("computer.lease.queue_empty");
  }

  return {
    self,
    /** Взять или продлить; занято другим — Error(.busy) с тем, кто держит и как его спросить. */
    acquire({ task } = {}) {
      const clean = task === undefined || task === null ? null : cleanTask(task);
      const result = withLeaseLock(env, () => {
        const data = readLeaseFile(env);
        const holder = data.holder;
        if (holder && holder.agentId !== self.agentId && !stale(holder)) return { busy: holder };
        const at = iso();
        const mine = holder && holder.agentId === self.agentId && !stale(holder);
        const next = {
          agentId: self.agentId, name: self.name, engine: self.engine, project: self.project, pid: self.pid,
          since: mine ? holder.since : at, lastActivity: at, task: clean ?? (mine ? holder.task ?? "" : ""),
        };
        // Взял — из очереди себя убрал; остальные ждут уже этого держателя.
        writeLease(env, { holder: next, waiters: data.waiters.filter((w) => w.agentId !== self.agentId) });
        return { holder: next };
      });
      if (result.busy) {
        const text = t()("computer.lease.busy", { ...holderParams(result.busy), ask: askLine(result.busy) });
        throw Object.assign(new Error(text), { busy: true });
      }
      stopPollIfDone();
      armIdle();
      return result.holder;
    },
    /** Держу ли я сейчас. */
    mine() {
      const holder = readLeaseFile(env).holder;
      return Boolean(holder && holder.agentId === self.agentId && !stale(holder));
    },
    /** Держит ли кто-то другой (живой). */
    other() {
      const holder = readLeaseFile(env).holder;
      return Boolean(holder && holder.agentId !== self.agentId && !stale(holder));
    },
    /** Отдать (только свою) и сказать ждущим. */
    release(reason = "done") {
      if (idleTimer) { timers.clear(idleTimer); idleTimer = null; }
      const out = withLeaseLock(env, () => {
        const data = readLeaseFile(env);
        if (!data.holder || data.holder.agentId !== self.agentId) return null;
        writeLease(env, { holder: null, waiters: [] });
        return { holder: data.holder, waiters: data.waiters };
      });
      if (out) tell(out.waiters, out.holder, reason);
      return Boolean(out);
    },
    status() {
      const tr = t();
      try { sweep(); } catch { /* замок занят — покажем как есть */ }
      const data = readLeaseFile(env);
      const queue = queueLine(data.waiters);
      if (!data.holder) return `${tr("computer.lease.status_free")} ${queue}`;
      if (data.holder.agentId === self.agentId) return `${tr("computer.lease.status_mine", holderParams(data.holder))} ${queue}`;
      return `${tr("computer.lease.status_busy", holderParams(data.holder))} ${queue} ${tr("computer.lease.status_hint", { ask: askLine(data.holder) })}`;
    },
    /** Встать в очередь: освободится — письмо от панели. */
    wait() {
      const tr = t();
      try { sweep(); } catch { /* ниже — под замком */ }
      const out = withLeaseLock(env, () => {
        const data = readLeaseFile(env);
        if (!data.holder || stale(data.holder)) return { free: true };
        if (data.holder.agentId === self.agentId) return { mine: true };
        let place = data.waiters.findIndex((w) => w.agentId === self.agentId) + 1;
        if (!place) {
          data.waiters.push({ agentId: self.agentId, name: self.name, engine: self.engine, since: iso() });
          place = data.waiters.length;
          writeLease(env, data);
        }
        return { place, holder: data.holder };
      });
      if (out.free) return tr("computer.lease.wait_free");
      if (out.mine) return tr("computer.lease.wait_mine");
      // Держатель может умереть молча: пока стою в очереди, проверяю сам.
      if (!poll) { poll = timers.every(() => { try { sweep(); } catch { /* в следующий раз */ } }, pollMs); poll?.unref?.(); }
      return tr("computer.lease.wait_queued", { place: out.place, name: out.holder.name });
    },
    sweep,
    /** Конец процесса: своя аренда отдаётся, таймеры гаснут. */
    close() {
      try { this.release("exit"); } catch { /* каталог консоли недоступен */ }
      if (poll) { timers.stop(poll); poll = null; }
      if (idleTimer) { timers.clear(idleTimer); idleTimer = null; }
    },
  };
}

/**
 * Аренда для процесса агента по окружению, или null: не агент панели (нет
 * AGENT_CONSOLE_AGENT_ID) или проверка без подставного каталога консоли — до живых данных
 * проверка не дотянется.
 */
export function computerLease({ env = process.env, pid = process.pid, ...rest } = {}) {
  if (env.AGENT_CONSOLE_TEST === "1" && !String(env.AGENT_CONSOLE_HOME ?? "").trim()) return null;
  const self = leaseSelf(env, pid);
  return self ? createLease({ env, self, ...rest }) : null;
}
