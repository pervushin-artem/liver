// Замки экземпляров одними именами на всех системах (docs/ПЕРЕНОС.md, «Интерфейс платформы»):
// служба держит замок супервизора (второй супервизор того же реестра не встаёт) и спрашивает,
// держит ли кто-то замок экземпляра агента (лаунчер жив — второго не поднимать).
//
// - Windows — именованные мьютексы, те же, что у PowerShell: супервизор — Get-PanelMutexName
//   (panel/agent-status.ps1, его держит panel/launch-all.ps1), агент — Get-AgentInstanceMutexNames
//   (panel/agent-instance.ps1, их держат agents/*/launch.ps1). Имена здесь — те же один в один
//   (хэш, ключ пути, префикс; сверяет tests/test-platform-win-mutex.mjs исполнением PowerShell):
//   служба Node и супервизор PowerShell не встанут вдвоём, и любой из них видит лаунчер другого.
//   Держит мьютексы постоянный помощник снимков (process-memory.mjs, win-mutex.cs) — тот же
//   powershell.exe, второго на службу нет. Помощник держит мьютекс, пока открыт его stdin:
//   служба вышла или убита — stdin закрыт, помощник уходит, ядро снимает мьютекс.
// - Linux и macOS — сокеты posix-lease.mjs: супервизор — имя службы (console-core/service), агент —
//   имя каталога из agent-lease.mjs, которое держит лаунчер.
//
// Пути — как у PowerShell: полный путь (GetFullPath) без завершающих «\» и «/», строчными
// (ToLowerInvariant — по одному знаку: «Σ» → «σ» и в конце слова, «İ» остаётся «İ»). Короткие
// имена 8.3 («RUNNER~1») GetFullPath .NET Framework раскрывает в длинные у существующих частей
// пути — здесь их раскрывает настоящий путь существующей части (realpath); ссылки он при этом
// тоже разрешает, а GetFullPath — нет: расходятся только пути, где есть и «~», и ссылка. Части
// пути с точкой или пробелом на конце GetFullPath срезает, а path.win32 — нет; такие папки
// Windows сама создавать не даёт.

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { win32 } from "node:path";

import { agentDirLeaseDigest } from "../agent-lease.mjs";
import { consoleHome, defaultConsoleHome } from "../paths.mjs";
import { acquirePosixLease, defaultRunDir, posixLeaseHeld } from "./posix-lease.mjs";
import { createWindowsHelper } from "./process-memory.mjs";

/** Прежнее имя мьютекса реестра по умолчанию: его узнаёт панель старой версии. */
const DEFAULT_PANEL_MUTEX = "Local\\AgentConsolePanel";
/** Имена своих функций; что угодно другое помощнику не уходит (в строке просьбы — ни пробела, ни переноса). */
const MUTEX_NAME = /^Local\\AgentConsole[A-Za-z0-9-]+$/;

const sha256 = (text) => createHash("sha256").update(String(text), "utf8").digest("hex");

/** Ключ пути, как Get-AgentInstancePathKey: полный путь Windows без «\» и «/» в конце, строчными. */
function windowsPathKey(path) {
  return lowerInvariant(longNames(win32.resolve(String(path))).replace(/[\\/]+$/, ""));
}

/** Короткие имена 8.3 существующей части пути — длинными, как GetFullPath; без «~» — как есть. */
function longNames(full) {
  if (!full.includes("~")) return full;
  const rest = [];
  for (let prefix = full; ; prefix = win32.dirname(prefix)) {
    try {
      const real = realpathSync.native(prefix);
      return rest.length ? win32.join(real, ...rest.reverse()) : real;
    } catch {
      // Этой части пути нет (или не открыть) — раскрыть ту, что выше; дошли до корня — как есть.
      if (win32.dirname(prefix) === prefix) return full;
      rest.push(win32.basename(prefix));
    }
  }
}

/**
 * Строчные, как .NET ToLowerInvariant: знак за знаком, без правил по соседям и без раскрытия в
 * два знака. toLowerCase() JS даёт «ς» в конце слова и «i̇» (два знака) из «İ», а .NET — «σ» и
 * «İ» как есть (сверено исполнением PowerShell 5.1); иначе хэш другой и чужой замок не виден.
 */
function lowerInvariant(text) {
  let out = "";
  for (const ch of text) {
    const lower = ch.toLowerCase();
    out += [...lower].length === 1 ? lower : ch;
  }
  return out;
}

/** Имя мьютекса супервизора по каталогу реестра — как Get-PanelMutexName. */
export function supervisorMutexName(home, defaultHome) {
  const key = windowsPathKey(home);
  return key === windowsPathKey(defaultHome) ? DEFAULT_PANEL_MUTEX : `${DEFAULT_PANEL_MUTEX}-${sha256(key).slice(0, 16)}`;
}

/** Имена мьютексов экземпляра агента: каталог, и бот, если токен есть, — как Get-AgentInstanceMutexNames. */
export function agentInstanceMutexNames(stateDir, token = "") {
  const names = [`Local\\AgentConsole-Agent-Dir-${sha256(`dir|${windowsPathKey(stateDir)}`).slice(0, 32)}`];
  const bot = String(token ?? "").trim();
  if (bot) names.push(`Local\\AgentConsole-Agent-Bot-${sha256(`bot|${bot}`).slice(0, 32)}`);
  return names;
}

/** Имя сокета службы Linux и macOS (console-core/service/service.mjs): одна служба на реестр. */
export function supervisorLeaseDigest(env = process.env) {
  return sha256(`service:${consoleHome(env)}`).slice(0, 16);
}

/** Ответ помощника на просьбу о мьютексе → held | busy | free | released; «FAIL» — исключение. */
export function mutexAnswer(text) {
  const line = String(text ?? "").trimEnd().split("\n").pop();
  const m = /^END (held|busy|free|released)$/.exec(line);
  if (m) return m[1];
  throw new Error(`mutex: ${line.startsWith("FAIL ") ? line.slice(5) : `unexpected reply «${line}»`}`);
}

function windowsLocks(own, shared) {
  let helper = shared;
  const use = () => (helper ??= own());
  const mine = new Set();
  async function ask(verb, name) {
    if (!MUTEX_NAME.test(name)) throw new Error(`mutex: bad name ${name}`);
    return mutexAnswer(await use().request(`${verb} ${name}`));
  }
  return {
    async holdSupervisor(env = process.env) {
      const name = supervisorMutexName(consoleHome(env), defaultConsoleHome(env));
      // Отметка — до просьбы: две одновременные просьбы одного процесса не получат два замка.
      if (mine.has(name)) throw new Error("mutex: already held by this process");
      mine.add(name);
      const h = use();
      // Подписка и «не выходить по простою» — до просьбы: помощник, ушедший сразу после
      // ответа, должен отметить замок потерянным, а не оставить его «взятым».
      let lostReason = null;
      let reportLost;
      const lost = new Promise((done) => { reportLost = done; });
      const off = h.onEnd((reason) => { off(); mine.delete(name); lostReason = reason; reportLost(reason); });
      const unkeep = h.keep();
      const drop = () => { off(); mine.delete(name); unkeep(); };
      let answer;
      try { answer = await ask("HOLD", name); } catch (error) { drop(); throw error; }
      if (lostReason) throw lostReason;
      if (answer !== "held") { drop(); return null; }
      let released = false;
      return {
        name,
        /** Сбудется, если замок пропал без release (помощник упал, завис или закрыт): причина. */
        lost,
        async release() {
          if (released || lostReason) return;
          released = true;
          drop();
          mutexAnswer(await h.request(`RELEASE ${name}`));
        },
      };
    },
    /** Держит ли кто-то (другой процесс) замок каталога агента. */
    async agentHeld(stateDir) {
      return (await ask("PROBE", agentInstanceMutexNames(stateDir)[0])) === "held";
    },
    /** Закрыть помощника, если его подняли эти замки; общий закрывает его хозяин. */
    close() { if (helper && helper !== shared) helper.close(); },
  };
}

function posixLocks(runDir) {
  return {
    async holdSupervisor(env = process.env) {
      const lease = await acquirePosixLease(supervisorLeaseDigest(env), { runDir });
      // Сокет держит сам процесс: пока он жив, владение не пропадает.
      return lease && { name: lease.path, lost: new Promise(() => {}), release: lease.release };
    },
    async agentHeld(stateDir) {
      let digest;
      try { digest = agentDirLeaseDigest(stateDir); } catch (error) { if (error.code === "ENOENT") return false; throw error; }
      return posixLeaseHeld(digest, { runDir });
    },
    close() { /* помощника нет */ },
  };
}

/**
 * Замки экземпляров этой системы.
 * holdSupervisor(env) → { name, lost, release() } или null (держит другой супервизор);
 * agentHeld(stateDir) → true | false. close() — отпустить своего помощника.
 * @param {object} [o]
 * @param {object} [o.helper] помощник Windows, общий с таблицей процессов (process-table.mjs)
 * @param {string} [o.runDir] каталог сокетов Linux и macOS (закрытый, 0700)
 */
export function createInstanceLocks({ platform = process.platform, helper = null, runDir = defaultRunDir(), makeHelper = createWindowsHelper } = {}) {
  return platform === "win32" ? windowsLocks(makeHelper, helper) : posixLocks(runDir);
}
