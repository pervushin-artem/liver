// Процессы агентов службы Linux и macOS (service.mjs): запуск, опознание, остановка. Агенты —
// отдельные процессы и переживают перезапуск службы. Процесс узнаётся по номеру, команде И
// отметке старта: номер система выдаёт заново, и сигнал ушёл бы чужому. Жив, но не опознан
// (ps не ответил) — неизвестно: ни второй копии, ни сигнала. Номер и отметка запущенного —
// <runtime>/processes/<хэш ключа>.json.

import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { basename, join } from "node:path";

import { runtimeDir } from "../agent-status.mjs";
import { readJsonOptional, writeFileAtomic } from "../fsutil.mjs";
import { TextError } from "../i18n.mjs";

/**
 * Тот ли это процесс. Решает отметка старта; команда — вторая проверка. Полный путь не
 * сверяется: не-ASCII знаки ps при LC_ALL=C может исказить, а имена лаунчеров латинские.
 * У Claude лаунчера два (по чатам и общий): режим переключили на ходу — работающий
 * лаунчер прежнего режима всё равно свой, иначе служба его не видела бы и не остановила.
 */
export function isAgentProcess(info, agent, stamp) {
  if (!info || !stamp || info.stamp !== stamp) return false;
  if (!(agent.scripts ?? [agent.script]).some((script) => info.commandLine.includes(basename(script)))) return false;
  return /[^\x21-\x7e]/.test(agent.arg) || info.commandLine.endsWith(` ${agent.arg}`);
}

/**
 * processes — {identity, exists, signal, start, kill} (real.mjs или подмена в тестах); claimed(agent) —
 * номер, который агент записал о себе сам (claimedPid, fleet.mjs); stopMs — сколько ждать мягкой
 * остановки; pause(ms) — ожидание; reap(agent) — уборка ушедших из группы потомков по метке.
 */
export function createAgentProcesses({ env, processes, claimed, log, now, stopMs, pause, reap }) {
  const processDir = join(runtimeDir(env), "processes");
  const processFile = (agent) => join(processDir, `${createHash("sha256").update(agent.key).digest("hex").slice(0, 24)}.json`);
  /** Номер живого процесса агента или 0. Жив, но не опознан — исключение. */
  function pidOf(agent) {
    let saved = null;
    try { saved = readJsonOptional(processFile(agent)); } catch { /* испорчена — процесс неизвестен, сигналов не шлём */ }
    if (Number.isSafeInteger(saved?.pid) && saved.pid > 1) {
      const info = processes.identity(saved.pid);
      // Порядок важен: процесс мог завершиться между опознанием и этой проверкой.
      if (!info && processes.exists(saved.pid)) throw new TextError("registry.service.process_unknown", { pid: saved.pid });
      if (isAgentProcess(info, agent, saved.stamp)) return saved.pid;
    }
    return adopt(agent);
  }
  /**
   * Копия, запущенная мимо службы (вручную из терминала): номер — из файлов самого агента,
   * а свой ли это лаунчер — по командной строке. Свой — служба берёт его под присмотр, как
   * поднятый ею: виден, останавливается, не считается упавшим. Чужой или мёртвый — 0.
   */
  function adopt(agent) {
    const pid = claimed(agent);
    if (!pid || !processes.exists(pid)) return 0;
    const info = processes.identity(pid);
    // Отметку старта сверить не с чем (процесс не наш) — значит, нужна точная командная
    // строка: агент, его скрипт и его аргумент. Без неё номер из устаревшего файла мог бы
    // указать на лаунчер ДРУГОГО агента, и «остановить» снимало бы чужого.
    if (!isAgentProcess(info, agent, info?.stamp) || !info.commandLine.endsWith(` ${agent.arg}`)) return 0;
    writeFileAtomic(processFile(agent), JSON.stringify({ key: agent.key, pid, stamp: info.stamp }));
    log(`${agent.key}: найден запущенный мимо службы, pid ${pid} — беру под присмотр`);
    return pid;
  }
  async function startProcess(agent) {
    const pid = await processes.start(agent, env);
    const info = processes.identity(pid);
    if (!info) {
      if (!processes.exists(pid)) { log(`${agent.key}: завершился сразу после запуска`); return; }
      // Без отметки старта им нельзя управлять — неуправляемых не оставляем.
      await processes.kill({ process: { pid } });
      throw new TextError("registry.service.process_unknown_killed", { pid });
    }
    writeFileAtomic(processFile(agent), JSON.stringify({ key: agent.key, pid, stamp: info.stamp }));
    log(`${agent.key}: запущен, pid ${pid}`);
  }
  async function stopProcess(agent) {
    let pid = pidOf(agent);
    if (!pid) return;
    processes.signal(pid, "SIGTERM");
    for (const deadline = now() + stopMs; now() < deadline;) {
      await pause(200);
      if (!(pid = pidOf(agent))) break;
    }
    if (pid) {
      log(`${agent.key}: не остановился за ${stopMs / 1000} с — снимаю принудительно`);
      await processes.kill({ process: { pid } });
      for (let i = 0; i < 25 && pidOf(agent); i++) await pause(200);
      if (pidOf(agent)) throw new TextError("registry.service.process_not_stopped", { pid });
    }
    rmSync(processFile(agent), { force: true });
    log(`${agent.key}: остановлен`);
    // Ушедшие из группы потомки (setsid, двойной fork) — по метке LIVER_AGENT_ID.
    try { await reap(agent); } catch (error) { log(`${agent.key}: уборка процессов: ${error.message}`); }
  }

  /** Когда поднят текущий claude: консоль (claude-shim), а до её отметки — лаунчер. */
  function processStart(row) {
    for (const pid of [row.consolePid, row.pid]) {
      if (!pid) continue;
      const created = processes.identity(pid)?.created;
      if (Number.isFinite(created)) return created;
    }
    return null;
  }

  return { pidOf, startProcess, stopProcess, processStart };
}
