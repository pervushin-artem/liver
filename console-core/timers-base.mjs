// Основа таймеров: пути файлов каталога консоли, замок хранилища, пульс файлов и место
// слушателя в сессии агента. Часть таймеров панели (console-core/timers.mjs — корень,
// docs/ТАЙМЕРЫ.md).
//
// Модуль лёгкий намеренно: его и только его (с путями и замком) держит слушатель таймеров
// (timer-listener.mjs), который ждёт всю жизнь сессии каждого агента Claude. Каждый
// загруженный модуль — память этого процесса, поэтому здесь нет словарей, реестра и
// расписания; всё тяжёлое слушатель загружает, только когда в ящике появилось событие.
// Лёгкость держит tests/test-timers.mjs (граф импортов слушателя).

import { mkdirSync, statSync, utimesSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";

import { withFileLock } from "./file-lock.mjs";
import { readJsonOrDefault } from "./fsutil.mjs";
import { consoleHome } from "./paths.mjs";
import { pidAlive } from "./platform/processes.mjs";

// --- пути ---------------------------------------------------------------------

export function timersFile(env = process.env) { return join(consoleHome(env), "timers.json"); }
export function timersDir(env = process.env) { return join(consoleHome(env), "timers"); }
export function inboxDir(agentId, env = process.env) { return join(timersDir(env), "inbox", agentId); }
export function keyFile(agentId, env = process.env) { return join(timersDir(env), "keys", `${agentId}.key`); }
export function listenerFile(agentId, env = process.env) { return join(timersDir(env), "listeners", `${agentId}.json`); }
export function startRequestFile(agentId, env = process.env) { return join(timersDir(env), "start-requests", `${agentId}.json`); }
export function historyFile(agentId, env = process.env) { return join(timersDir(env), "history", `${agentId}.jsonl`); }
export function panelStateFile(env = process.env) { return join(timersDir(env), "panel-state.json"); }
export function daemonFile(env = process.env) { return join(timersDir(env), "daemon.json"); }

// --- замок хранилища ------------------------------------------------------------
//
// Общий замок на файл (file-lock.mjs): держат миллисекунды; оставшийся от упавшего процесса
// снимается по смерти владельца или по возрасту. busy — ошибка «не дождались»: у ядра — текст
// словаря (timers-store.mjs), у слушателя — простая ошибка в его журнал.
export function withStoreLock(env, fn, { timeoutMs = 10_000, busy } = {}) {
  mkdirSync(timersDir(env), { recursive: true });
  return withFileLock(join(timersDir(env), "store.lock"), fn, { timeoutMs, alive: pidAlive, ...(busy ? { busy } : {}) });
}

// --- пульс ----------------------------------------------------------------------
//
// Живость демона и слушателей — по пульсу, а не только по номеру процесса: после перезагрузки
// номер из файла достаётся другому процессу, и «жив» по номеру значило бы «демона больше не
// поднимут», а «Остановить → Всё» сняло бы чужую программу. Живым считается тот, кто отметился
// (файл переписан или тронут) после загрузки машины и не пропустил три пульса подряд — как
// держатели консолей (console-core/holder-client.mjs).
export const LISTENER_BEAT_MS = 10_000;
const MISSED_BEATS = 3;
export function beatFresh(file, beatMs, { now = Date.now(), bootedAt = Date.now() - uptime() * 1000 } = {}) {
  let at;
  try { at = statSync(file).mtimeMs; } catch { return false; }
  return at > bootedAt && now - at < MISSED_BEATS * beatMs;
}
/** Отметиться: тронуть свой файл, не переписывая его. */
export function touchBeat(file) {
  const t = new Date();
  try { utimesSync(file, t, t); return true; } catch { return false; }
}

// --- место слушателя ----------------------------------------------------------------

/** alive — слушатель жив и отмечается; sessionAlive — и его сессия (номер из того же файла). */
export function readListener(agentId, env = process.env) {
  const file = listenerFile(agentId, env);
  const listener = readJsonOrDefault(file, null);
  if (!listener) return null;
  // Слушатель без отметки beat — прежней версии (сессия поднята до обновления): он не
  // отбивает пульс, и судить его можно только по номеру процесса — но лишь если файл
  // записан после загрузки машины. Иначе служба сочла бы его мёртвой и доставила бы событие
  // второй раз вводом в консоль.
  const fresh = listener.beat ? beatFresh(file, LISTENER_BEAT_MS) : beatFresh(file, Infinity);
  return { ...listener, fresh, alive: fresh && pidAlive(listener.pid), sessionAlive: fresh && pidAlive(listener.claudePid) };
}
