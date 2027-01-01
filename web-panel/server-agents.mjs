// Проекты и агенты в веб-панели: завести, поменять, сменить движок, тестовый вопрос модели,
// убрать; роль, токен бота и список доступа агента. Что расширяет досягаемость — под кодом 2FA.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  CODEX_SANDBOXES, addProject, checkAccessForEngine, createAgent, emptyConfig, idFromName, idProblem, leftoverDir, projectsRoot, readPrompt, removeAgent,
  saveAgentChanges, setAgentModel, updateProject, updateRegistry, withAllowedUser, withDmPolicy, withGroup, withoutAllowedUser, withoutGroup,
  writeBotToken, writeCodexToken, writePrompt,
} from "../console-core/index.mjs";
import { agentAlive, changeEngine, changeEngineText } from "../console-core/engine-switch.mjs";
import { engineOf, knownEngine } from "../console-core/engines.mjs";
import { accessStatus, approveAccessVerified, changeAccessApproved, disableAccess, forgetReach, isEnrolled, readReach, revertAccess } from "../console-core/guard.mjs";
import { pathKey } from "../console-core/platform/paths.mjs";
import { forgetDeepseekAgent } from "../console-core/deepseek.mjs";
import { FALLBACK, panelTranslator, readLanguage } from "../console-core/i18n.mjs";
import { SETTING_FIELDS, recordEvent } from "../console-core/agent-history.mjs";
import { HttpError } from "./server-errors.mjs";
import { accessSummary, guardKind } from "./server-guard.mjs";

// Настройки, которые расширяют досягаемость агента (другой проект или папка, песочница
// слабее, сеть, работа без изоляции, браузер владельца, общая сессия вместо сессии на чат),
// — под кодом, когда 2FA включена (аудит 03.12.2026): иначе украденная cookie или CSRF,
// которым список доступа не поменять, открыли бы агенту чужой проект. Сужение — без кода.
export function widensAgent(agent, changes) {
  const rank = (sandbox) => CODEX_SANDBOXES.indexOf(sandbox);
  const turnsOn = (key) => changes[key] === true && agent[key] !== true;
  // Общий режим отдаёт каждому допущенному чату сессию с полными правами (docs/ЧАТЫ.md),
  // а в режиме «сессия на чат» чужие чаты ограничены.
  const shares = changes.chatRouting?.mode === "shared" && (agent.chatRouting?.mode ?? "shared") !== "shared";
  return (changes.project !== undefined && changes.project !== agent.project)
    || (changes.sandbox !== undefined && rank(changes.sandbox) > rank(agent.sandbox ?? "workspace-write"))
    || turnsOn("networkAccess") || turnsOn("allowNoIsolation") || turnsOn("browser") || shares;
}

/** Папка сравнивается по правилам системы: на Linux «/W» и «/w» — разные папки. */
export function widensProject(project, changes, platform = process.platform) {
  const moved = (key) => changes[key] !== undefined && String(changes[key] ?? "").trim() !== ""
    && pathKey(String(changes[key]).trim(), platform) !== pathKey(String(project[key] ?? ""), platform);
  // Снять «только свои файлы» — открыть проект агентам других проектов, а его агентам — их.
  const opened = changes.isolated !== undefined && changes.isolated !== true && project.isolated === true;
  return moved("workDir") || moved("dataDir") || (changes.isolation === "shared-user" && project.isolation === "separate-user") || opened;
}

// Жив ли агент — одна проверка на панель и смену движка (console-core/engine-switch.mjs).
const pluginAlive = agentAlive;

/**
 * state(session) — снимок панели (server-state.mjs); requireElevation, elevateIfEnrolled,
 * requireInstructing — 2FA (server-guard.mjs); deepseekRevoke — server-deepseek.mjs;
 * probeModel — подмена createPanel.
 */
export function createAgents({ env, tr, path, loadOrEmpty, findAgent }, { state, requireElevation, elevateIfEnrolled, requireInstructing, deepseekRevoke, probeModel }) {
  let probeBusy = false;

  function changeAccess(id, session, transform, change = "") {
    requireElevation(session);
    const { stateDir, engine } = findAgent(id);
    // Список даёт guard: второе чтение файла здесь захватило бы правку, сделанную после сверки.
    // Что движок не умеет (у Codex — спаривание и группы), отвергается ДО записи и
    // до одобрения: одобрить правило, которое мост не исполнит, нельзя.
    changeAccessApproved(guardKind(engine), id, (access) => {
      const next = transform(access);
      checkAccessForEngine(engine, next);
      return next;
    }, { env, how: "panel" });
    if (change) recordEvent(id, "access", typeof change === "string" ? { change } : change, { env });
    return accessSummary(stateDir, env, id, engine);
  }

  /** Правка реестра в историю: модель — отдельной строкой, прочее — названиями полей, без значений. */
  function recordSettings(before, after) {
    if (!before || !after) return;
    if ((before.defaultModel ?? "") !== (after.defaultModel ?? "")) recordEvent(after.id, "model", { from: before.defaultModel ?? "", to: after.defaultModel ?? "" }, { env });
    const fields = SETTING_FIELDS.filter((f) => JSON.stringify(before[f] ?? null) !== JSON.stringify(after[f] ?? null));
    if (fields.length) recordEvent(after.id, "settings", { fields, ...(fields.includes("enabled") ? { enabled: after.enabled !== false } : {}) }, { env });
  }

  const routes = [
    // Новый проект — новая папка для агентов (и существующая годится): расширение, как
    // перенос проекта в другую папку.
    ["POST", /^\/api\/projects$/, (body, _, session) => {
      elevateIfEnrolled(session);
      updateRegistry((found) => {
        const config = found ?? emptyConfig();
        // Новичку достаточно названия: id выводится из него, папка — в agent-projects профиля.
        const id = String(body?.id ?? "").trim() || idFromName(body?.name, { taken: config.projects.map((p) => p.id), fallback: "project" });
        const workDir = String(body?.workDir ?? "").trim() || join(env.USERPROFILE || homedir(), "agent-projects", id);
        return addProject(config, { ...body, id, workDir });
      }, path);
      return state(session);
    }],
    ["PATCH", /^\/api\/projects\/([a-z0-9-]+)$/, (body, [id], session) => {
      updateRegistry((found) => {
        const config = found ?? emptyConfig();
        // Расширение ли это — по той записи, поверх которой ляжет правка.
        const project = config.projects.find((p) => p.id === id);
        if (project && widensProject(project, body ?? {})) elevateIfEnrolled(session);
        return updateProject(config, id, body);
      }, path);
      return state(session);
    }],

    ["POST", /^\/api\/agents$/, (input, _, session) => {
      // id можно не задавать: он выводится из названия агента (purpose).
      const body = { ...input, id: String(input?.id ?? "").trim() || idFromName(input?.purpose, { taken: loadOrEmpty().agents.map((a) => a.id), fallback: "agent" }) };
      const allowedUsers = Array.isArray(body.allowedUsers) ? body.allowedUsers : [];
      // Без движка — движок по умолчанию; неизвестный — отказ, а не агент Claude.
      const engine = engineOf(body.engine).id;
      // Новый агент — роль, бот, проект и песочница сразу: при 2FA — по коду, как любое
      // расширение. С допущенными это ещё и «вписать людей в доступ»: без 2FA — нельзя.
      elevateIfEnrolled(session);
      if (allowedUsers.length > 0) requireElevation(session);
      // Уровень «весь компьютер» хранится по id (guard.mjs, readReach): оставшийся от
      // прежнего агента с тем же id достался бы новому без кода.
      if (idProblem(body.id) === "" && readReach(String(body.id), env) === "computer") {
        throw new HttpError(409, tr("server.reach_leftover", { id: String(body.id) }));
      }
      const futureDir = idProblem(body.id) === "" ? leftoverDir({ engine, id: String(body.id), project: idProblem(body.project) === "" ? body.project : "" }, env) : null;
      if (isEnrolled(env) && futureDir && existsSync(join(futureDir, "access.json"))) {
        // Каталог мог остаться от прежнего агента с неодобренным списком:
        // дописать к нему людей и одобрить разом значило бы одобрить и чужих.
        const before = accessStatus(guardKind(engine), String(body.id), { env, dir: futureDir });
        if (["drift", "unapproved", "tampered"].includes(before.state)) {
          throw new HttpError(409, tr("server.unapproved_leftover"));
        }
      }
      createAgent({
        id: body.id, engine, project: body.project, purpose: body.purpose, role: body.role,
        defaultModel: body.defaultModel, prompt: body.prompt, token: body.token, allowedUsers,
        effort: body.effort, sandbox: body.sandbox, networkAccess: body.networkAccess === true,
        approvalPolicy: body.approvalPolicy, allowNoIsolation: body.allowNoIsolation === true,
        // DeepSeek: галочка «данные этого агента уходят в DeepSeek» — на каждого агента.
        cloudConsent: body.cloudConsent === true,
      }, {
        env, path, t: panelTranslator(env),
        // Подписан ровно посчитанный список: перечитанный мог бы уже содержать чужую правку.
        ...(isEnrolled(env) ? {
          changeAccess: (id, transform, dir) => changeAccessApproved(guardKind(engine), id, (access) => {
            const next = transform(access);
            checkAccessForEngine(engine, next);
            return next;
          }, { env, how: "panel", dir }),
        } : {}),
      });
      recordEvent(String(body.id), "created", { engine }, { env });
      return { ...state(session), created: body.id };
    }],
    ["PATCH", /^\/api\/agents\/([a-z0-9-]+)$/, (body, [id], session) => {
      const { agent, stateDir } = findAgent(id);
      const check = (current) => { if (widensAgent(current, body ?? {})) elevateIfEnrolled(session); };
      check(agent);
      const { defaultModel, ...rest } = body ?? {};
      // Каталог агента лежит в папке проекта и переезжает вместе с ним.
      if (rest.project !== undefined && rest.project !== agent.project && projectsRoot(env) && pluginAlive(stateDir, agent.engine)) throw new HttpError(409, tr("server.agent_online"));
      if (Object.keys(rest).length) saveAgentChanges(id, rest, { env, path, check });
      if (defaultModel !== undefined) setAgentModel(id, defaultModel, { env, path });
      recordSettings(agent, loadOrEmpty().agents.find((a) => a.id === id));
      return state(session);
    }],
    // Сменить движок: тот же бот, люди, роль и история чата (console-core/engine-switch.mjs).
    // На Claude у агента права пользователя, а не песочница Codex, — при 2FA это по коду.
    ["POST", /^\/api\/agents\/([a-z0-9-]+)\/engine$/, async (body, [id], session) => {
      const { agent } = findAgent(id);
      const engine = String(body?.engine ?? "");
      // Ведущий Claude работает с правами пользователя, без песочницы Codex.
      if (knownEngine(engine)?.harness === "claude" && agent.engine !== engine) elevateIfEnrolled(session);
      // Облачная модель по ключу: данные агента уходят поставщику и тратятся деньги владельца —
      // под кодом, как заведение такого агента.
      if (knownEngine(engine)?.modelSource === "api" && agent.engine !== engine) elevateIfEnrolled(session);
      const result = await changeEngine(id, engine, { model: body?.model || undefined, consent: body?.consent === true, env, path });
      if (agent.engine !== engine) recordEvent(id, "engine", { from: agent.engine, to: engine }, { env });
      if (knownEngine(agent.engine)?.modelSource === "api" && agent.engine !== engine) await deepseekRevoke();
      return { ...state(session), message: changeEngineText(result, panelTranslator(env)) };
    }],
    // «Тестовый вопрос» агенту на модели этой машины или DeepSeek: один неизменный вопрос
    // (probe.prompt) его модели тем же путём, что его ходы, — его шлюз, согласие и предел
    // расходов (control probe, model-server/daemon.mjs). Без переписки, инструментов и
    // Telegram: ответ — только сюда. Только владелец (сессия, CSRF и Origin — как у всех
    // /api); без 2FA: ничего не меняет и никого не допускает. Один вопрос за раз.
    ["POST", /^\/api\/agents\/([a-z0-9-]+)\/probe$/, async (_, [id]) => {
      const { agent } = findAgent(id);
      const caps = engineOf(agent.engine);
      if (caps.modelServer !== true) throw new HttpError(400, tr("probe.error.not_model"));
      if (probeBusy) throw new HttpError(409, tr("models.server.error.probe_busy"));
      probeBusy = true;
      try {
        let reply;
        try { reply = await probeModel(env, { agent: id, engine: caps.id, lang: readLanguage(env) ?? FALLBACK }); }
        catch (error) { throw new HttpError(409, error?.key ? tr(error.key, error.params) : String(error?.message ?? error)); }
        const ms = Number.isFinite(reply?.ms) ? reply.ms : null;
        if (reply?.ok === true) return { ok: true, answer: String(reply.answer ?? ""), ms };
        const kind = String(reply?.kind ?? "failed");
        const error = kind.startsWith("cloud_") ? tr(`codex.cloud.error.${kind.slice(6)}`) : tr(`probe.error.${kind}`);
        return { ok: false, kind, error, ms };
      } finally { probeBusy = false; }
    }],
    // Убрать из реестра. Каталог состояния (токен, доступ, история) и роль
    // остаются на диске: удалить их — решение человека, а не кнопки. Живого
    // агента убрать нельзя: консольная панель потеряла бы его и не остановила.
    // Уровень «весь компьютер» уходит вместе с агентом: он одобрен этому агенту, а не id.
    ["DELETE", /^\/api\/agents\/([a-z0-9-]+)$/, async (_, [id], session) => {
      const { agent, stateDir } = findAgent(id);
      if (pluginAlive(stateDir, agent.engine)) throw new HttpError(409, tr("server.agent_online"));
      // Согласие DeepSeek снимается до удаления из реестра: не снялось (настройка занята) — отказ,
      // и агент на месте; наоборот осталось бы согласие на id, который получит новый агент.
      if (forgetDeepseekAgent(id, { env })) await deepseekRevoke();
      forgetReach(id, env);
      updateRegistry((config) => removeAgent(config ?? emptyConfig(), id), path);
      return state(session);
    }],
    ["GET", /^\/api\/agents\/([a-z0-9-]+)\/prompt$/, (_, [id]) => {
      const { config } = findAgent(id);
      return { prompt: readPrompt(config, id, env) };
    }],
    ["PUT", /^\/api\/agents\/([a-z0-9-]+)\/prompt$/, (body, [id], session) => {
      const { config } = findAgent(id);
      requireInstructing(session);
      writePrompt(config, id, body.prompt, env);
      recordEvent(id, "prompt", {}, { env });
      return { saved: true };
    }],
    ["PUT", /^\/api\/agents\/([a-z0-9-]+)\/token$/, (body, [id], session) => {
      // Другой бот — другой хозяин переписки: всё, что агент пишет, читал бы владелец бота.
      elevateIfEnrolled(session);
      const { stateDir, engine } = findAgent(id);
      if (engineOf(engine).tokenStore === "codex-token") writeCodexToken(stateDir, body.token, { env });
      else writeBotToken(stateDir, body.token);
      recordEvent(id, "token", {}, { env });
      return { tokenSet: true };
    }],
    ["POST", /^\/api\/agents\/([a-z0-9-]+)\/access\/users$/, (body, [id], session) =>
      changeAccess(id, session, (a) => withAllowedUser(a, body.userId), "user-added")],
    ["DELETE", /^\/api\/agents\/([a-z0-9-]+)\/access\/users\/(\d+)$/, (_, [id, user], session) =>
      changeAccess(id, session, (a) => withoutAllowedUser(a, user), "user-removed")],
    ["PUT", /^\/api\/agents\/([a-z0-9-]+)\/access\/dm-policy$/, (body, [id], session) => {
      if (body.policy === "disabled") {
        const { stateDir, engine } = findAgent(id);
        disableAccess(guardKind(engine), id, { env });
        recordEvent(id, "access", { change: "disabled" }, { env });
        return accessSummary(stateDir, env, id, engine);
      }
      return changeAccess(id, session, (a) => withDmPolicy(a, body.policy), { change: "dm-policy", policy: String(body.policy ?? "") });
    }],
    ["PUT", /^\/api\/agents\/([a-z0-9-]+)\/access\/groups\/(-\d+)$/, (body, [id, chat], session) =>
      changeAccess(id, session, (a) => withGroup(a, chat, {
        requireMention: body.requireMention !== false,
        allowFrom: Array.isArray(body.allowFrom) ? body.allowFrom : undefined,
      }), "group-added")],
    ["DELETE", /^\/api\/agents\/([a-z0-9-]+)\/access\/groups\/(-\d+)$/, (_, [id, chat], session) =>
      changeAccess(id, session, (a) => withoutGroup(a, chat), "group-removed")],
    // Изменение, сделанное в обход панели: одобрить (нужен код) или отменить (сужение — без кода).
    ["POST", /^\/api\/agents\/([a-z0-9-]+)\/access\/approve$/, (body, [id], session) => {
      requireElevation(session);
      const { stateDir, engine } = findAgent(id);
      if (!body.expect) throw new HttpError(400, tr("server.approve_expect_missing"));
      approveAccessVerified(guardKind(engine), id, { env, expect: String(body.expect) });
      recordEvent(id, "access", { change: "approved" }, { env });
      return accessSummary(stateDir, env, id, engine);
    }],
    ["POST", /^\/api\/agents\/([a-z0-9-]+)\/access\/revert$/, (_, [id]) => {
      const { stateDir, engine } = findAgent(id);
      revertAccess(guardKind(engine), id, { env });
      recordEvent(id, "access", { change: "reverted" }, { env });
      return accessSummary(stateDir, env, id, engine);
    }],
  ];

  return { routes };
}
