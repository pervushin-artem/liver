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
// Освобождается: computer_done; процесс-держатель умер (номер процесса не жив или аренда взята
// до загрузки машины); LEASE_IDLE_MS без действий.
//
// Владелец забрал управление (Ctrl+Esc или движение мыши) — компьютер не свободен: аренда
// переходит «владельцу» (holder.owner), иначе следующий агент тут же снова перехватил бы его
// ввод. Её снимает только простой ввода самого владельца OWNER_IDLE_MS (Windows —
// GetLastInputInfo через помощник computer-win.ps1, macOS — HIDIdleTime из ioreg, Linux —
// xprintidle или xssstate; ownerIdleReader в claude-router/computer.mjs), а если простой не
// узнать — OWNER_FALLBACK_MS от начала. Новое сообщение владельца агенту пропускает только
// этого агента (владелец говорит с ним): ownerAt — когда владелец последний раз писал ему. Тот же агент берёт снова без отказа. Освободилась — каждому
// ждущему панель пишет письмо тем же путём, что письма агентов (очередь получателя, спящего
// будит), с пометкой «[Панель]». Смерть держателя и простой замечает тот, кто посмотрит
// первым: сам держатель (таймер простоя), ждущие (опрос, пока стоят в очереди) или любой,
// кто берётся за компьютер.

import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { computerStatusCommand, timerCommand } from "./agent-session.mjs";
import { loadConfig } from "./config.mjs";
import { knownEngine } from "./engines.mjs";
import { isLockContention, writeFileAtomic } from "./fsutil.mjs";
import { FALLBACK, readLanguage, translator } from "./i18n.mjs";
import { projectClosed } from "./isolation.mjs";
import { configPath, consoleHome } from "./paths.mjs";
import { MAIL_TIMER_ID, adapters, pidAlive, requestStart, resolveAgent } from "./timers.mjs";
import { LEASE_IDLE_MS, leaseDir, leaseFile, readLeaseFile, staleReason } from "./computer-lease-file.mjs";

export { LEASE_IDLE_MS, leaseDir, leaseFile, readLeaseFile, staleReason };
/** Как часто ждущий проверяет, не умер ли держатель. */
export const LEASE_POLL_MS = 15_000;
export const TASK_MAX = 120;
/** Аренда «владелец» снимается, когда он столько не трогал мышь и клавиатуру. */
export const OWNER_IDLE_MS = 5 * 60_000;
/** Простой ввода не узнать — аренда «владелец» держится столько от начала. */
export const OWNER_FALLBACK_MS = 10 * 60_000;
const NAME_MAX = 40;
const LOCK_STALE_MS = 10_000;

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

const writeLease = (env, data) => writeFileAtomic(leaseFile(env), JSON.stringify(data));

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
 * release(reason) — отдать (done | idle | exit); ownerTook() — владелец забрал управление: аренда
 * ему; checkOwner() — снять её по его простою; status(), wait() — тексты для агента.
 */
export function createLease({ env = process.env, self, now = Date.now, alive = pidAlive, notify = deliverPanelNotice, timers = { set: setTimeout, clear: clearTimeout, every: setInterval, stop: clearInterval }, idleMs = LEASE_IDLE_MS, pollMs = LEASE_POLL_MS, platform = process.platform } = {}) {
  const t = () => textsFor(env);
  const iso = () => new Date(now()).toISOString();
  const stale = (holder) => staleReason(holder, { now: now(), alive, idleMs });
  let idleTimer = null;
  let poll = null;
  // Простой ввода владельца, мс, или null — не узнать (createComputer даёт ownerIdleReader).
  let readIdle = async () => null;

  function tell(waiters, holder, reason) {
    const tr = t();
    const text = tr(`computer.lease.freed_${holder.owner ? "owner_done" : reason}`, { name: holder.name, minutes: Math.round(idleMs / 60_000) });
    for (const w of waiters) {
      if (w.agentId === holder.agentId) continue;
      try { notify(w.agentId, `${text} ${tr("computer.lease.freed_tail")}`, { env, now: new Date(now()) }); } catch { /* письмо не дошло — ждущий спросит computer_status */ }
    }
  }

  /**
   * Аренда «владелец»: снять, если владелец OWNER_IDLE_MS не трогал ввод (простой не узнать —
   * OWNER_FALLBACK_MS от начала), и сказать ждущим. → была ли снята.
   */
  async function checkOwner() {
    const hold = readLeaseFile(env).holder;
    if (!hold?.owner) return false;
    let idle = null;
    try { idle = await readIdle(); } catch { idle = null; }
    const done = Number.isFinite(idle) && idle >= 0 ? idle >= OWNER_IDLE_MS : now() - Date.parse(hold.since) >= OWNER_FALLBACK_MS;
    if (!done) return false;
    const out = withLeaseLock(env, () => {
      const data = readLeaseFile(env);
      // Пока читали простой, аренда могла смениться: снимаем только ту же.
      if (!data.holder?.owner || data.holder.since !== hold.since) return null;
      writeLease(env, { holder: null, waiters: [] });
      return data;
    });
    if (out) tell(out.waiters, out.holder, "owner_done");
    stopPollIfDone();
    return Boolean(out);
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

  // Свой простой (или конец резерва) замечает сам держатель: ждущим — письмо.
  function armIdle(delay = idleMs) {
    if (idleTimer) timers.clear(idleTimer);
    idleTimer = timers.set(() => { idleTimer = null; try { sweep(); } catch { /* следующий посмотрит сам */ } }, delay + 1000);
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

  function ownerBusyText(holder) { return t()("computer.lease.owner_busy", { time: clock(holder.since) }); }

  function holderParams(holder) {
    const tr = t();
    return {
      name: holder.name, engine: engineLabel(holder.engine), since: clock(holder.since),
      seconds: Math.max(0, Math.round((now() - Date.parse(holder.lastActivity)) / 1000)), task: holder.task || tr("computer.lease.no_task"),
    };
  }

  /** «Зарезервирован до HH:MM.» — пока резерв идёт, иначе "". */
  function reservedNote(holder) {
    const until = Date.parse(holder?.reservedUntil);
    return Number.isFinite(until) && now() < until ? ` ${t()("computer.lease.reserved_until", { time: clock(holder.reservedUntil) })}` : "";
  }

  function queueLine(waiters) {
    const tr = t();
    return waiters.length ? tr("computer.lease.queue", { names: waiters.map((w) => `«${w.name}»`).join(", ") }) : tr("computer.lease.queue_empty");
  }

  return {
    self,
    /** Взять или продлить; занято другим — Error(.busy) с тем, кто держит и как его спросить. */
    acquire({ task, ownerAt = null } = {}) {
      const clean = task === undefined || task === null ? null : cleanTask(task);
      const result = withLeaseLock(env, () => {
        const data = readLeaseFile(env);
        const holder = data.holder;
        // Владелец за компьютером: пропускает только агента, которому он написал после этого.
        if (holder?.owner && !stale(holder)) {
          if (!(Number.isFinite(ownerAt) && ownerAt > Date.parse(holder.since))) return { busy: holder };
        } else if (holder && holder.agentId !== self.agentId && !stale(holder)) return { busy: holder };
        const at = iso();
        const mine = holder && holder.agentId === self.agentId && !stale(holder);
        const next = {
          agentId: self.agentId, name: self.name, engine: self.engine, project: self.project, pid: self.pid,
          since: mine ? holder.since : at, lastActivity: at, task: clean ?? (mine ? holder.task ?? "" : ""),
          ...(mine && holder.reservedUntil ? { reservedUntil: holder.reservedUntil } : {}),
        };
        // Взял — из очереди себя убрал; остальные ждут уже этого держателя.
        writeLease(env, { holder: next, waiters: data.waiters.filter((w) => w.agentId !== self.agentId) });
        return { holder: next };
      });
      if (result.busy) {
        const text = result.busy.owner ? ownerBusyText(result.busy) : `${t()("computer.lease.busy", { ...holderParams(result.busy), ask: askLine(result.busy) })}${reservedNote(result.busy)}`;
        throw Object.assign(new Error(text), { busy: true });
      }
      stopPollIfDone();
      const until = Date.parse(result.holder.reservedUntil);
      armIdle(Number.isFinite(until) ? Math.max(0, until - now()) : idleMs);
      return result.holder;
    },
    /**
     * Резерв на minutes минут (computer_reserve): аренда держится без действий — простой не в
     * счёт, пока он идёт; вызов снова продлевает (до сейчас + minutes). Конец — computer_done,
     * срок, Ctrl+Esc владельца (аренда — ему), смерть процесса-держателя.
     */
    reserve(minutes, { task, ownerAt } = {}) {
      this.acquire({ task, ownerAt });
      const until = new Date(now() + minutes * 60_000).toISOString();
      const holder = withLeaseLock(env, () => {
        const data = readLeaseFile(env);
        if (!data.holder || data.holder.agentId !== self.agentId) return null;
        data.holder.reservedUntil = until;
        writeLease(env, data);
        return data.holder;
      });
      if (!holder) throw Object.assign(new Error(t()("computer.lease.not_mine")), { busy: true });
      armIdle(minutes * 60_000);
      return holder;
    },
    /** Простой ввода владельца: async () => мс | null. */
    useIdleReader(fn) { if (typeof fn === "function") readIdle = fn; },
    checkOwner,
    /**
     * Владелец забрал управление у меня: аренда — ему, очередь ждёт его. Письма ждущим — когда
     * он закончит (checkOwner), а не сейчас.
     */
    ownerTook() {
      if (idleTimer) { timers.clear(idleTimer); idleTimer = null; }
      return withLeaseLock(env, () => {
        const data = readLeaseFile(env);
        if (data.holder?.owner) return false;
        if (data.holder && data.holder.agentId !== self.agentId && !stale(data.holder)) return false;
        writeLease(env, { holder: { owner: true, agentId: "", name: t()("computer.lease.owner_name"), since: iso(), lastActivity: iso(), from: self.agentId, task: "" }, waiters: data.waiters.filter((w) => w.agentId !== self.agentId) });
        return true;
      });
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
      if (data.holder.owner) return `${ownerBusyText(data.holder)} ${queue}`;
      const reserved = reservedNote(data.holder);
      if (data.holder.agentId === self.agentId) return `${tr("computer.lease.status_mine", holderParams(data.holder))}${reserved} ${queue}`;
      return `${tr("computer.lease.status_busy", holderParams(data.holder))}${reserved} ${queue} ${tr("computer.lease.status_hint", { ask: askLine(data.holder) })}`;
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
      if (out.holder.owner) {
        if (!poll) { poll = timers.every(() => { try { sweep(); } catch { /* в следующий раз */ } checkOwner().catch(() => {}); }, pollMs); poll?.unref?.(); }
        return tr("computer.lease.wait_queued_owner", { place: out.place });
      }
      // Держатель может умереть молча: пока стою в очереди, проверяю сам.
      if (!poll) { poll = timers.every(() => { try { sweep(); } catch { /* в следующий раз */ } checkOwner().catch(() => {}); }, pollMs); poll?.unref?.(); }
      return tr("computer.lease.wait_queued", { place: out.place, name: out.holder.name });
    },
    sweep,
    /** Команда для своих скриптов: «компьютер у меня?» (код 0 — да, 3 — пауза). */
    /** Ответ computer_reserve: до какого времени и команда для скриптов. */
    reservedText(until, minutes) { return t()("computer.lease.reserved", { time: clock(until.toISOString()), minutes, command: this.statusCommand() }); },
    statusCommand() { return computerStatusCommand({ home: consoleHome(env), platform, agentId: self.agentId }); },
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
