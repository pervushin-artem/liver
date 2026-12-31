// Что известно об агенте Claude в общем режиме: чем занята сессия (транскрипт), слышит ли она
// Telegram (канал), доверена ли папка проекта, восстановлен ли вход — и состояние строки из этого.
// Один модуль на три системы: на Linux и macOS его зовёт лаунчер (launch-claude-shared.mjs), на Windows
// агент — чужой процесс, и спрашивать должна служба. То же у супервизора PowerShell —
// panel/agent-activity.ps1, agent-status.ps1 и лестница supervisor-rows.ps1; одни ответы на один
// вход держат tests/fixtures/supervisor-parity (transcript-activity.json, claude-shared*).
//
// Проход дешёвый: у неизменившегося транскрипта — один stat, у изменившегося — чтение хвоста (транскрипт
// бывает в сотни мегабайт). Папка транскрипта, доверие и вход спрашиваются только когда нужны.

import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

import { pidAlive } from "./platform/processes.mjs";
import { claudeProjectsRoot } from "./session-state.mjs";
import { TAIL_BYTES, claudeLoginAt, findTranscript, loginRenewedAfter, meaningfulTail, transcriptActivity } from "./transcript-activity.mjs";
import { limitActive } from "./usage-limit.mjs";
import { isAgentWorkDirTrusted } from "./workspace-trust.mjs";

/** Канал пропал на миг (плагин переподключается) — не тревога: столько же ждёт Test-ChannelLossConfirmed. */
export const CHANNEL_LOSS_MS = 30_000;
/** Ответ о доверии стоит чтения реестра и всего файла настроек Claude Code. */
const TRUST_MS = 30_000;
/** Последнее сообщение дальше обычного хвоста (за ним — огромная запись) ищется в таком. */
const FAR_TAIL_BYTES = 4 * 1024 * 1024;

const NO_SESSION = Object.freeze({ activity: Object.freeze({ busy: false, stall: null, stallKind: null }), lastMessageAt: null, writtenAt: null });
/** Файл есть, но не читается, и прежнего ответа нет: «простаивает» здесь — догадка, по ней агента усыпили бы. */
const UNREAD = Object.freeze({ ...NO_SESSION, activity: Object.freeze({ ...NO_SESSION.activity, busy: true }) });

/** Последние maxBytes файла строками; первая бывает обрезана (cut). Не прочитался — исключение. */
function tail(path, maxBytes) {
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(maxBytes, size));
    const read = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return { lines: buffer.toString("utf8", 0, read).split("\n"), cut: buffer.length < size };
  } finally { closeSync(fd); }
}

/** Время последней записи user или assistant (мс) или null; без разбора JSON: хвост бывает в мегабайты. */
function lastMessageAt(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!/"type"\s*:\s*"(?:user|assistant)"/i.test(lines[i])) continue;
    const at = Date.parse(/"timestamp"\s*:\s*"([^"]+)"/i.exec(lines[i])?.[1]);
    if (Number.isFinite(at)) return at;
  }
  return null;
}

/**
 * Транскрипт: activity — transcriptActivity последних строк; lastMessageAt — последнее сообщение
 * разговора (не нашлось — время файла); writtenAt — время файла. read — для замера.
 */
export function transcriptFacts(path, { mtimeMs, read = tail }) {
  const near = read(path, TAIL_BYTES);
  return {
    activity: transcriptActivity(meaningfulTail(near)),
    lastMessageAt: lastMessageAt(near.lines) ?? (near.cut ? lastMessageAt(read(path, FAR_TAIL_BYTES).lines) : null) ?? mtimeMs,
    writtenAt: mtimeMs,
  };
}

/** Отпечаток bot.pid: меняется с каждой записью плагина; null — файла нет. */
export function botPidStamp(stateDir) {
  const file = join(stateDir, "bot.pid");
  try { return `${statSync(file, { bigint: true }).mtimeNs} ${readFileSync(file, "utf8")}`; } catch { return null; }
}

/**
 * Жив ли плагин Telegram этого запуска: он пишет свой номер в bot.pid каталога агента. stale — отпечаток
 * файла до запуска консоли: нетронутый с тех пор — от прошлого запуска, и его номер мог достаться чужой
 * программе. Удалять файл нельзя: по нему новый плагин находит и гасит осиротевший. На Windows ту же
 * принадлежность решает поиск агентов (channel в agent-search.mjs): плагин — под сеансом агента.
 */
export function pluginAlive(stateDir, { stale, alive = pidAlive } = {}) {
  let pid = 0;
  try { pid = Number(readFileSync(join(stateDir, "bot.pid"), "utf8").trim()); } catch { return false; } // файла нет — и плагина нет
  return Number.isSafeInteger(pid) && pid > 0 && botPidStamp(stateDir) !== stale && alive(pid);
}

/**
 * Состояние сессии по транскрипту. Вход восстановлен — это уже обрыв, его будят; лимит подписки —
 * «ЛИМИТ» до своего срока, потом тоже обрыв (usage-limit.mjs).
 */
export function sharedState(activity, { loginAt = null, now = Date.now() } = {}) {
  if (activity.stall && activity.stallKind === "limit" && limitActive(activity.limit, now)) return "limit";
  if (activity.stall) return activity.stallKind === "auth" && !loginRenewedAfter(activity.stall, loginAt) ? "need-login" : "api-stall";
  return activity.busy ? "working" : "idle";
}

/**
 * Факты об агентах общего режима. lossMs — сколько канал должен молчать подряд, чтобы это вошло в
 * состояние. trusted, loginAt, read, now — для проверок.
 */
export function createClaudeFacts({
  env = process.env, projectsRoot = claudeProjectsRoot(env), lossMs = CHANNEL_LOSS_MS, now = Date.now,
  trusted = isAgentWorkDirTrusted, loginAt = () => claudeLoginAt(env), read = tail,
} = {}) {
  const agents = new Map(); // id → { sessionId, path, stamp, transcript, lostSince, trust }

  function transcriptOf(entry, sessionId) {
    if (entry.sessionId !== sessionId) Object.assign(entry, { sessionId, path: null, stamp: "", transcript: null });
    try {
      let info = entry.path && statSync(entry.path, { throwIfNoEntry: false });
      if (!info) {
        entry.path = findTranscript(projectsRoot, sessionId);
        info = entry.path && statSync(entry.path, { throwIfNoEntry: false });
      }
      if (!info) { entry.stamp = ""; entry.transcript = null; return NO_SESSION; }
      const stamp = `${info.ino} ${info.size} ${info.mtimeMs}`;
      if (stamp !== entry.stamp) { entry.transcript = transcriptFacts(entry.path, { mtimeMs: info.mtimeMs, read }); entry.stamp = stamp; }
    } catch (error) {
      if (!error.code) throw error;
      // Файл занят: ответ — прежний, а отпечаток не сменился — следующий проход прочтёт снова.
    }
    return entry.transcript ?? UNREAD;
  }

  /** Папка проекта не доверена — claude стоит на вопросе о доверии; не узнать — просто «без канала». */
  function channelProblem(entry, agentId) {
    if (!entry.trust || now() - entry.trust.at >= TRUST_MS) entry.trust = { at: now(), value: trusted({ agentId, env }) };
    return entry.trust.value === false ? "trust-prompt" : "no-channel";
  }

  return {
    /**
     * Агент с живой сессией: channel — слышит ли она Telegram сейчас; settling — канал ещё
     * поднимается, его отсутствие в состояние не входит. Ответ: state — код agent-states.json;
     * activity и loginAt — для будильника (createWakePlan); limit — { at, until } у state «limit»;
     * lastMessageAt, writtenAt — мс или null.
     */
    look({ agentId, sessionId, channel, settling = false }) {
      const entry = agents.get(agentId) ?? { sessionId: null, path: null, stamp: "", transcript: null, lostSince: null, trust: null };
      agents.set(agentId, entry);
      const { activity, lastMessageAt: messageAt, writtenAt } = transcriptOf(entry, sessionId);
      entry.lostSince = channel ? null : entry.lostSince ?? now();
      const login = activity.stallKind === "auth" ? loginAt() : null;
      const lost = !channel && !settling && now() - entry.lostSince >= lossMs;
      const state = lost ? channelProblem(entry, agentId) : sharedState(activity, { loginAt: login, now: now() });
      return {
        state, activity, loginAt: login, lastMessageAt: messageAt, writtenAt,
        limit: state === "limit" ? { at: activity.limit.at, until: activity.limit.until ?? null } : null,
      };
    },
    /** Сессии больше нет: следующая начинает отсчёт канала заново, память не растёт. */
    forget(agentId) { agents.delete(agentId); },
  };
}
