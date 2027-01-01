// Что известно об агенте Claude в общем режиме: чем занята сессия (транскрипт), слышит ли она
// Telegram (канал), доверена ли папка проекта, восстановлен ли вход — и состояние строки из этого.
// Один модуль на три системы: на Linux и macOS его зовёт лаунчер (launch-claude-shared.mjs), на Windows
// агент — чужой процесс, и спрашивать должна служба. То же у супервизора PowerShell —
// panel/agent-activity.ps1, agent-status.ps1 и лестница supervisor-rows.ps1; одни ответы на один
// вход держат tests/fixtures/supervisor-parity (transcript-activity.json, claude-shared*).
//
// Проход дешёвый: у неизменившегося транскрипта — два stat, у выросшего — чтение дописанного
// (createTranscriptFinder и readTranscript, transcript-activity.mjs). Папка транскрипта, доверие и вход спрашиваются только когда нужны.

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { pidAlive } from "./platform/processes.mjs";
import { createHelperWatch } from "./session-helpers.mjs";
import { claudeProjectsRoot } from "./session-state.mjs";
import { BUSY, IDLE, activitySince, claudeLoginAt, createTranscriptFinder, loginRenewedAfter, openTranscript, readTranscript } from "./transcript-activity.mjs";
import { limitActive } from "./usage-limit.mjs";
import { isAgentWorkDirTrusted } from "./workspace-trust.mjs";

/** Канал пропал на миг (плагин переподключается) — не тревога: столько же ждёт Test-ChannelLossConfirmed. */
export const CHANNEL_LOSS_MS = 30_000;
/** Ответ о доверии стоит чтения реестра и всего файла настроек Claude Code. */
const TRUST_MS = 30_000;

/** Ход закончен, работают помощники: агент занят, но ввод принимает (takesInput). */
const WAITS_HELPERS = Object.freeze({ ...BUSY, helpers: true });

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
 * состояние. find — поиск транскрипта по номеру сессии (createTranscriptFinder). trusted, loginAt, open,
 * now — для проверок.
 */
export function createClaudeFacts({
  env = process.env, projectsRoot = claudeProjectsRoot(env), lossMs = CHANNEL_LOSS_MS, now = Date.now,
  trusted = isAgentWorkDirTrusted, loginAt = () => claudeLoginAt(env), open = openTranscript,
  find = createTranscriptFinder({ projectsRoot }),
} = {}) {
  const helpers = createHelperWatch({ now, open });
  const agents = new Map(); // id → { sessionId, transcript, lostSince, trust }; transcript — ответ readTranscript

  /** Занятость и время последнего сообщения (мс или null — разговора ещё нет). */
  function transcriptOf(entry, sessionId, startedAt) {
    if (entry.sessionId !== sessionId) Object.assign(entry, { sessionId, transcript: null });
    // Который из файлов сессии — её разговор, спрашивается каждый раз: пишут бывает уже в другой.
    try {
      const path = find(sessionId);
      if (entry.transcript?.path !== path) entry.transcript = null;
      entry.transcript = path && readTranscript(path, entry.transcript, { open });
    } catch (error) {
      if (!error.code) throw error;
      // Файл занят: ответ — прежний, а без него «простаивает» было бы догадкой, по ней агента усыпили бы.
      if (!entry.transcript) return { activity: BUSY, messageAt: null };
    }
    const seen = entry.transcript;
    if (!seen) return { activity: IDLE, messageAt: null };
    const activity = activitySince(seen, startedAt);
    // Свой ход закончен, а помощники работают — агент не свободен (session-helpers.mjs).
    const waits = !activity.busy && !activity.stall && helpers.working(seen, { startedAt });
    return { activity: waits ? WAITS_HELPERS : activity, messageAt: seen.lastMessageAt ?? seen.mtimeMs };
  }

  /** Папка проекта не доверена — claude стоит на вопросе о доверии; не узнать — просто «без канала». */
  function channelProblem(entry, agentId) {
    if (!entry.trust || now() - entry.trust.at >= TRUST_MS) entry.trust = { at: now(), value: trusted({ agentId, env }) };
    return entry.trust.value === false ? "trust-prompt" : "no-channel";
  }

  return {
    /**
     * Агент с живой сессией: startedAt — когда запущен её процесс (мс; null — неизвестно): ход прежнего
     * процесса той же сессии — не работа этого; channel — слышит ли она Telegram сейчас; settling — канал
     * ещё поднимается, его отсутствие в состояние не входит. Ответ: state — код agent-states.json;
     * activity и loginAt — для будильника (createWakePlan); limit — { at, until } у state «limit»;
     * helpers — своего хода нет, но работают помощники; lastMessageAt — время последнего сообщения
     * разговора (сообщений нет — самого файла), мс или null.
     */
    look({ agentId, sessionId, startedAt, channel, settling = false }) {
      const entry = agents.get(agentId) ?? { sessionId: null, transcript: null, lostSince: null, trust: null };
      agents.set(agentId, entry);
      const { activity, messageAt } = transcriptOf(entry, sessionId, startedAt);
      entry.lostSince = channel ? null : entry.lostSince ?? now();
      const login = activity.stallKind === "auth" ? loginAt() : null;
      const lost = !channel && !settling && now() - entry.lostSince >= lossMs;
      const state = lost ? channelProblem(entry, agentId) : sharedState(activity, { loginAt: login, now: now() });
      return {
        state, activity, loginAt: login, lastMessageAt: messageAt, helpers: activity.helpers === true,
        limit: state === "limit" ? { at: activity.limit.at, until: activity.limit.until ?? null } : null,
      };
    },
    /** Продолжить чужой отсчёт молчания канала (мс или null) — того, кто смотрел за агентом раньше. */
    restore(agentId, { lostSince }) { agents.set(agentId, { sessionId: null, transcript: null, lostSince, trust: null }); },
    /** Сессии больше нет: следующая начинает отсчёт канала заново, память не растёт. */
    forget(agentId) { agents.delete(agentId); },
  };
}
