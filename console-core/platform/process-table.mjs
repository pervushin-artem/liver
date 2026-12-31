// Процессы машины на проход службы агентов — одни имена на Windows, Linux и macOS
// (docs/ПЕРЕНОС.md, «Интерфейс платформы»): processIdentity, isProgramRunning,
// hasBackgroundWork, backgroundCommands, processMemoryMb. Служба зовёт refresh() раз в проход
// и дальше спрашивает таблицу сколько угодно раз без запуска программ.
//
// - Windows — один снимок всех процессов на проход постоянным помощником
//   (process-memory.mjs, process-snapshot-win.cs): номер, родитель, время старта, имя,
//   командная строка, приватный рабочий набор. Отдельный powershell.exe на каждый номер
//   (processIdentity в processes.mjs) стоит до секунды и больше — на тике в секунду непригоден.
// - Linux и macOS — те же функции processes.mjs и agent-processes.mjs, что и раньше (/proc, ps
//   на вопрос): refresh() ничего не делает. Отметка старта (stamp) там та же, что пишет служба.
//
// Снимок — взгляд на начало прохода. Процесс, поднятый после него, таблица не знает (null —
// вызывающий его не трогает) до следующего refresh(). Снимок не удался — остаётся прежний, а
// неполадка уходит в onFailure один раз на серию сбоев (onRecover — когда снова удался), как
// Get-ProcessSnapshot супервизора Windows: пустой снимок показал бы всех агентов закрытыми.
// Прежний снимок старше staleMs — «не узнать» для всех функций: номер за это время мог
// достаться другому процессу. Опознание строже: после неудачного снимка — сразу «не узнать»
// (по нему процесс снимают или берут под присмотр, и чужой с тем же номером — беда), а
// фоновая работа корня, которого в снимке нет (поднят после снимка), — «идёт».
//
// Отметка старта Windows — время старта из GetProcessTimes в мс. Прежнее опознание
// (Win32_Process.CreationDate) даёт то же число для процесса, поднятого при нынешнем часовом
// сдвиге (сверяет tests/test-platform-process-table.mjs); у процесса, поднятого до перевода
// часов, CIM может разойтись на час — отметки, записанные прежней дорогой, при переходе на
// таблицу переписываются, а не сверяются.

import { isProgramRunning } from "./agent-processes.mjs";
import { createWindowsHelper } from "./process-memory.mjs";
import {
  backgroundCommands, hasBackgroundWork, indexSnapshot, pidAlive, processIdentity, processMemoryMb, treeTotalsIn, workingDescendantsIn,
} from "./processes.mjs";

/** Прежний снимок дольше этого после сбоев — уже не правда о номерах. */
const STALE_MS = 120_000;
/** Сколько команд фоновой работы называть — как backgroundCommands Linux и macOS. */
const COMMANDS_LIMIT = 20;
const MB = 1024 * 1024;

/** Linux и macOS: функции на вопрос, снимка нет. */
function posixTable() {
  return {
    refresh: async () => true,
    processIdentity, isProgramRunning, hasBackgroundWork, backgroundCommands, processMemoryMb,
    get index() { return null; },
    close() { /* помощника нет */ },
  };
}

/**
 * Таблица процессов этой системы.
 * @param {object} [o]
 * @param {{take(): Promise<{rows: object[]}>, close(): void}} [o.helper] помощник Windows (в проверках — подставной)
 * @param {(error: Error) => void} [o.onFailure] снимок не удался — один раз на серию
 * @param {() => void} [o.onRecover] снимок снова удался после сбоя
 */
export function createProcessTable({ platform = process.platform, helper = null, alive = pidAlive, now = Date.now, staleMs = STALE_MS,
  onFailure = () => {}, onRecover = () => {} } = {}) {
  if (platform !== "win32") return posixTable();
  let windows = helper;
  let snap = null; // { rows, index, at }
  let failing = false;

  /** Снять процессы. true — снимок новый; false — остался прежний (или никакого). */
  async function refresh() {
    windows ??= createWindowsHelper();
    try {
      const { rows } = await windows.take();
      if (!rows.length) throw new Error("process snapshot: empty");
      snap = { rows, index: indexSnapshot(rows), at: now() };
      if (failing) { failing = false; onRecover(); }
      return true;
    } catch (error) {
      if (!failing) { failing = true; onFailure(error); }
      return false;
    }
  }
  const current = () => (snap && now() - snap.at <= staleMs ? snap : null);

  return {
    refresh,
    /** Как processIdentity из processes.mjs: {commandLine, created, stamp}; не узнать — null. */
    processIdentity(pid) {
      const id = Number(pid);
      const s = current();
      if (!s || failing || !Number.isSafeInteger(id) || id <= 0 || !alive(id)) return null;
      const row = s.index.byPid.get(id);
      // Время старта есть только у процессов, которые помощник открыл (свой пользователь).
      return row && Number.isFinite(row.created) ? { commandLine: row.command ?? "", created: row.created, stamp: String(row.created) } : null;
    },
    /** Открыта ли программа: matches(имя процесса, например «photoshop.exe»); не узнать — null. */
    isProgramRunning(matches) {
      const s = current();
      return s ? s.rows.some((row) => matches(row.name ?? "")) : null;
    },
    /** Идёт ли у агента фоновая работа; не узнать (нет снимка, корня в нём нет) — «да»: усыпить значило бы её оборвать. */
    hasBackgroundWork(pid) {
      const s = current();
      if (!s || !s.index.byPid.has(Number(pid))) return true;
      return workingDescendantsIn(s.index, Number(pid), 1).length > 0;
    },
    /** Команды фоновой работы агента; не узнать — пусто. */
    backgroundCommands(pid) {
      const s = current();
      return s ? workingDescendantsIn(s.index, Number(pid), COMMANDS_LIMIT).map((item) => item.args) : [];
    },
    /** Память агентов вместе с потомками, МБ: Map(pid → МБ); не узнать — пусто. */
    processMemoryMb(pids) {
      const s = current();
      if (!s || !pids.length) return new Map();
      return new Map([...treeTotalsIn(s.index, pids, (row) => row.bytes)].map(([pid, bytes]) => [pid, Math.round(bytes / MB)]));
    },
    /** Указатели последнего снимка (indexSnapshot) — для поиска агентов (agent-search.mjs); не узнать — null. */
    get index() { return current()?.index ?? null; },
    /** Закрыть своего помощника; переданный (общий с замками, win-mutex.mjs) закрывает его хозяин. */
    close() { if (windows && windows !== helper) windows.close(); },
  };
}
