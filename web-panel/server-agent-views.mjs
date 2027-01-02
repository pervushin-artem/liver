// Чтение об агенте в веб-панели — ничего не меняет: чаты «сессии на чат» и разговор чата,
// лента «Что происходит», история, журнал; лицензии панели.

import { agentLogTail } from "../console-core/index.mjs";
import { engineOf, perChatAgent } from "../console-core/engines.mjs";
import { FALLBACK, panelTranslator, readLanguage } from "../console-core/i18n.mjs";
import { chatTranscript, routerChats } from "../console-core/chat-transcript.mjs";
import { activityNow, agentActivitySources, buildActivity, stepText } from "../console-core/activity-feed.mjs";
import { describeEvent, readEvents } from "../console-core/agent-history.mjs";
import { readNotices } from "../console-core/notices.mjs";
import { claudeProjectsRoot } from "../console-core/session-state.mjs";
import { HttpError } from "./server-errors.mjs";
import { codexBridgeState } from "./server-state.mjs";

/** fleet() — статус флота (server-state.mjs); ownerUserIdOf — владелец по 2FA (server-guard.mjs). */
export function createAgentViews({ env, tr, findAgent }, { fleet, ownerUserIdOf }) {
  /** Агент, у которого бывают чаты «сессии на чат» (engines.json, perChat); у движка без них — 404, а не пустой список. */
  function claudeChatAgent(id) {
    const found = findAgent(id);
    if (!engineOf(found.engine).perChat) throw new HttpError(404, tr("server.no_chat"));
    return found;
  }

  const routes = [
    // Чаты агента в режиме «сессия на чат» (Claude и движки под мостом Codex) и разговор одного из них — только чтение
    // (console-core/chat-transcript.mjs). Ключ — только из списка чатов агента; after — байт,
    // до которого окно уже показало разговор.
    ["GET", /^\/api\/agents\/([a-z0-9-]+)\/chats$/, (_, [id]) => {
      const { stateDir, engine } = claudeChatAgent(id);
      const t = panelTranslator(env);
      return { chats: routerChats(stateDir, { ownerUserId: ownerUserIdOf(), engine }).map((c) => ({ ...c, stateLabel: t.has(`state.${c.state}.label`) ? t(`state.${c.state}.label`) : c.state })) };
    }],
    ["GET", /^\/api\/agents\/([a-z0-9-]+)\/chats\/([^/]{1,80})\/transcript$/, (_, [id, key], __, url) => {
      const { stateDir, engine } = claudeChatAgent(id);
      if (!routerChats(stateDir, { engine }).some((c) => c.key === key)) throw new HttpError(404, tr("server.no_chat"));
      const raw = url.searchParams.get("after");
      const after = raw !== null && /^\d{1,15}$/.test(raw) ? Number(raw) : null;
      const t = panelTranslator(env);
      const lang = readLanguage(env) ?? FALLBACK;
      const session = String(url.searchParams.get("session") ?? "").toLowerCase() || null;
      return { key, ...chatTranscript({ stateDir, engine, key, projectsRoot: claudeProjectsRoot(env), after, session, step: (name, input) => stepText(name, input, t, lang), env }) };
    }],
    // Лента «Что происходит» агента — только чтение (console-core/activity-feed.mjs): ходы,
    // шаги, сообщения, сбои. after — непрозрачный курсор прошлого ответа, chat — ключ чата.
    ["GET", /^\/api\/agents\/([a-z0-9-]+)\/activity$/, (_, [id], __, url) => {
      const { agent, stateDir, engine } = findAgent(id);
      const rawChat = url.searchParams.get("chat");
      if (rawChat !== null && rawChat !== "" && !/^(dm|grp)-\d{1,20}$/.test(rawChat)) throw new HttpError(400, tr("server.no_chat"));
      const chat = rawChat || null;
      const t = panelTranslator(env);
      const lang = readLanguage(env) ?? FALLBACK;
      const sources = agentActivitySources({ engine, stateDir, perChat: perChatAgent(agent), chat, projectsRoot: claudeProjectsRoot(env), env });
      const { cursor, reset, entries, last } = buildActivity({ sources, after: url.searchParams.get("after"), chat, t, lang });
      const view = fleet();
      const entry = view.supervisor.running ? view.agents.find((a) => a.key === `${engine}:${id}`) ?? null : null;
      const restart = entry?.state === "need-login" && engineOf(engine).authFailureKind === "bridge-state" && codexBridgeState(stateDir, t).loginRestart;
      return { cursor, reset, entries, now: activityNow({ entry, states: view.states, last, chat, hint: restart ? t("dash.warn.codex_restart") : "", t }) };
    }],
    // Лицензии панели и программ в установке (console-core/notices.mjs).
    ["GET", /^\/api\/notices$/, () => ({ notices: readNotices() })],
    // История агента — вкладка «История» карточки (console-core/agent-history.mjs): новые
    // сверху, before — id последней показанной записи.
    ["GET", /^\/api\/agents\/([a-z0-9-]+)\/history$/, (_, [id], __, url) => {
      findAgent(id);
      const before = url.searchParams.get("before");
      if (before !== null && before !== "" && !/^[0-9a-z]{6,12}-[0-9a-f]{6}$/.test(before)) throw new HttpError(400, tr("server.bad_cursor"));
      const t = panelTranslator(env);
      const lang = readLanguage(env) ?? FALLBACK;
      const { entries, more } = readEvents(id, { env, before: before || null, limit: url.searchParams.get("limit") ?? undefined });
      return { entries: entries.map((e) => describeEvent(e, t, { lang })), more };
    }],
    ["GET", /^\/api\/logs\/(claude|codex|secretary)\/([^/]{1,80})$/, (_, [kind, name]) => agentLogTail(env, `${kind}:${name}`, { t: panelTranslator(env) })],
  ];

  return { routes };
}
