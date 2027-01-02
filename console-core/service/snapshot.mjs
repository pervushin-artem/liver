// Снимок службы для веб-панели (service.mjs): runtime/status.json и смены состояния в историю агентов.
import { createStateRecorder, lastStateEntry } from "../agent-history.mjs";
import { AGENT_STATES, statusPath } from "../agent-status.mjs";
import { ENGINES } from "../engines.mjs";
import { writeFileAtomic } from "../fsutil.mjs";
import { panelTranslator } from "../i18n.mjs";
import { nextSince } from "../state-since.mjs";

/** Зависимости — из объекта службы (service.mjs). */
export function createSnapshot({ env, memory, noticeLine, now, readDecisions }) {
  const startedAt = now();
  const since = new Map(); // key -> {state, at, approx}; at — мс или null; первый взгляд — console-core/state-since.mjs
  // Смены состояния — во вкладку «История» карточки, как у супервизора Windows (agent-history.mjs).
  const history = createStateRecorder({ env, now });

  function publish(rows) {
    const t = panelTranslator(env);
    const at = now();
    const used = memory(rows.flatMap((row) => [row.pid, row.consolePid]).filter(Boolean));
    const agents = rows.map(({ agent, pid, consolePid, wake, state, chats, lastActivity, limit, startedAt }) => {
      const entry = since.set(agent.key, nextSince(since.get(agent.key), { state, now: at, lastActivity, processStart: startedAt ?? null, history: () => (ENGINES.includes(agent.kind) ? lastStateEntry(agent.name, env) : null) })).get(agent.key);
      return {
        key: agent.key, kind: agent.kind, name: agent.name, role: agent.role, project: agent.project,
        model: agent.kind === "secretary" ? t(agent.autoReply ? "ps.secretary.mode.auto" : "ps.secretary.mode.drafts") : agent.model,
        state, label: (AGENT_STATES.some((s) => s.code === state) ? t(`state.${state}.label`) : state)
          // Сколько раз будили за эту полосу сбоя — как «СБОЙ API 2/3» у панели Windows.
          + (state === "api-stall" && wake?.attempt ? ` ${wake.attempt}/${wake.max}` : ""),
        since: entry.at === null ? null : new Date(entry.at).toISOString(), sinceApprox: entry.approx, lastActivity, pid: pid || null, memoryMb: (used.get(pid) ?? 0) + (consolePid ? used.get(consolePid) ?? 0 : 0), rootPids: [pid, consolePid].filter(Boolean),
        disabled: !agent.enabled, outsideTab: false, chats,
        // Лимит подписки: срок и чей (console-core/usage-limit.mjs) — для «Требуют внимания».
        limit: state === "limit" && limit ? { until: limit.until ?? null, engine: limit.engine } : null,
      };
    });
    writeFileAtomic(statusPath(env), JSON.stringify({
      version: 1, supervisor: { pid: process.pid, mode: "service", startedAt: new Date(startedAt).toISOString() },
      writtenAt: new Date(at).toISOString(), sleepEnabled: readDecisions().sleepEnabled,
      notice: noticeLine.text(at, t), agents,
    }));
    history.note(rows.filter((row) => ENGINES.includes(row.agent.kind))
      .map((row) => ({ agentId: row.agent.name, engine: row.agent.kind, state: row.state, limitUntil: row.limit?.until ?? null })));
  }

  return { publish };
}
