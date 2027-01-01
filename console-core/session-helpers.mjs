// Помощники сессии Claude Code (инструмент Agent): работают ли они сейчас.
//
// Агент раздал работу фоновым помощникам и закончил свой ход: последняя запись его транскрипта — ответ, а
// дочерних процессов нет — помощники живут внутри процесса claude. По одному транскрипту такой агент свободен,
// и служба усыпила бы его вместе с ними. Каждый помощник, и помощник помощника тоже, пишет свой журнал
// тем же форматом: <папка проекта>/<id сессии>/subagents/agent-<id>.jsonl, помощники сценария — глубже, в
// subagents/workflows/<запуск>/. По нему и видно, чем он занят.
//
// Помощник работает, если по последней содержательной записи его ход идёт, сделал её нынешний процесс сессии
// и она не старше helperQuietMinutes (supervisor-policy.json): зависший и брошенный агента вечно не держат.
// Закончивший ещё минуту держит сессию, пока та не записала его итог: между концом помощника и ходом, который
// он начнёт, агент не свободен.
//
// Тот же ответ у супервизора Windows — panel/session-helpers.ps1; равенство держит золотой набор
// tests/fixtures/supervisor-parity/claude-helpers.

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { SUPERVISOR_POLICY } from "./supervisor-policy.mjs";
import { openTranscript, readTranscript } from "./transcript-activity.mjs";

/** Молчит дольше — завис или брошен. Команда помощника на переднем плане столько не идёт, а долгая — это дочерний процесс. */
export const HELPER_QUIET_MS = SUPERVISOR_POLICY.sleep.helperQuietMinutes * 60_000;
/** Итог помощника доходит до сессии за секунды. */
const HELPER_HANDOFF_MS = SUPERVISOR_POLICY.sleep.helperHandoffSeconds * 1000;
/** На журналы смотрят не чаще: спрашивают на каждом проходе. */
const LOOK_MS = 5000;
/** Папки обходят заново и без повода: прежний помощник, которого продолжили, время своей папки не сдвигает. */
const SCAN_MS = 60_000;
const DEPTH = 3; // subagents/workflows/<запуск>
const HELPER_FILE = /^agent-.*\.jsonl$/;

/** Идёт ли ход того, чей журнал прочитан (ответ readTranscript): его начал процесс, запущенный в startedAt, и он не завис. */
export function turnGoing(seen, { startedAt = null, now = Date.now() } = {}) {
  const at = seen.activityAt ?? seen.mtimeMs;
  return seen.activity.busy && !(startedAt > 0 && at < startedAt) && now - at < HELPER_QUIET_MS;
}

/** Держит ли помощник сессию: работает или только что закончил, а сессия (последнее сообщение в mainAt) об этом ещё не записала. */
function helperHolds(seen, { startedAt = null, mainAt = null, now = Date.now() } = {}) {
  if (seen.activity.busy) return turnGoing(seen, { startedAt, now });
  const at = seen.lastMessageAt ?? seen.mtimeMs;
  return !(startedAt > 0 && at < startedAt) && now - at < HELPER_HANDOFF_MS && (mainAt === null || at > mainAt);
}

/** Можно ли набрать текст в консоль агента: он простаивает или только ждёт помощников — сам он ввод принимает. */
export const takesInput = (row) => row.state === "idle" || (row.state === "working" && row.helpers === true);

const mtimeOf = (path) => { try { return statSync(path).mtimeMs; } catch { return null; } }; // нет папки или файла — null

/** Память о помощниках многих сессий. Проход дешёвый: папки обходят, когда в них или в самой сессии что-то изменилось. */
export function createHelperWatch({ now = Date.now, open = openTranscript } = {}) {
  const sessions = new Map(); // транскрипт → { dirs, files, main, scannedAt, lookedAt, working }

  /** Папки помощников и журналы, которые ещё могут быть живы. */
  function scan(root, known, t) {
    const dirs = new Map();
    const files = new Map();
    const walk = (dir, depth) => {
      dirs.set(dir, mtimeOf(dir)); // до чтения: появившееся между ними увидит следующая сверка
      let items = [];
      try { items = readdirSync(dir, { withFileTypes: true }); } catch { return; } // папки нет — и помощников не было
      for (const item of items) {
        const path = join(dir, item.name);
        if (item.isDirectory()) { if (depth < DEPTH) walk(path, depth + 1); continue; }
        if (HELPER_FILE.test(item.name) && t - (mtimeOf(path) ?? 0) < HELPER_QUIET_MS) files.set(path, known?.get(path) ?? null);
      }
    };
    walk(root, 1);
    return { dirs, files };
  }

  function look(entry, startedAt, t) {
    for (const [path, known] of entry.files) {
      let seen = known;
      try { seen = readTranscript(path, known, { open }); } catch (error) {
        if (!error.code) throw error;
        if (!known) return true; // занят, а записан недавно: «никто не работает» было бы догадкой
      }
      if (!seen) { entry.files.delete(path); continue; }
      entry.files.set(path, seen);
      if (helperHolds(seen, { startedAt, mainAt: entry.main.lastMessageAt, now: t })) return true;
    }
    return false;
  }

  return {
    /**
     * Держат ли сессию помощники. main — её прочитанный транскрипт (readTranscript), startedAt — запуск
     * процесса сессии (мс; null — неизвестен).
     */
    working(main, { startedAt = null } = {}) {
      const t = now();
      let entry = sessions.get(main.path);
      const same = entry?.main === main && entry.startedAt === startedAt && t >= entry.lookedAt;
      if (same && t - entry.lookedAt < LOOK_MS) return entry.working;
      if (!same || t - entry.scannedAt >= SCAN_MS || [...entry.dirs].some(([dir, at]) => mtimeOf(dir) !== at)) {
        if (!entry && sessions.size >= 1000) sessions.clear(); // сессии сменяются, память не растёт
        entry = { ...scan(join(main.path.replace(/\.jsonl$/, ""), "subagents"), entry?.files, t), main, startedAt, scannedAt: t };
        sessions.set(main.path, entry);
      }
      return Object.assign(entry, { lookedAt: t, working: look(entry, startedAt, t) }).working;
    },
  };
}
