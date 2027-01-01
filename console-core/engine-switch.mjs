// Смена движка агента (любой движок таблицы: Claude, Codex, модель этой машины, DeepSeek) в том же чате Telegram (просьба владельца 22.12.2026:
// «бесшовный переход между моделями в рамках одного чата телеграма, с сохранением переписки»).
//
// Для человека это тот же агент: тот же бот, те же люди в доступе, та же роль и проект, та
// же история чата. Меняется только то, кто отвечает. Разговор движка не переносится (у
// Claude и Codex разные сессии), поэтому новый движок получает письмо панели: что его
// перевели, последние сообщения чата и задания, которые прежний ставил себе сам. Он
// просыпается, читает и сам пишет владельцу, что на связи.
//
// Порядок, как у заведения агента (provision.mjs): сначала всё проверяется, потом
// переносятся файлы, реестр — последним. Агент на время переноса остановлен и выключен в
// реестре: спящего не разбудит сообщение посреди переноса. Сбой на любом шаге возвращает всё,
// что сделано (undo-journal.mjs): прежний движок продолжает свой разговор.
//
//   claude → codex: токен из .env шифруется в token.dpapi (Linux, macOS — secrets/codex),
//                   архив чата — в state/chat-log, сессия Claude — в previous-claude-<время>;
//   codex → claude: токен в .env, архив чата — в chat-log, состояние моста — в previous-codex-<время>.
//
// Одобрение списка доступа (2FA) переходит к новому виду, только если список тот же, что
// одобрен кодом: людей перенос не добавляет. Иначе список ждёт кода владельца, как всегда.

import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { windowsProgram } from "./platform/exec-search.mjs";

import { defaultModelFor, loadConfig, modelIssue, updateRegistry } from "./config.mjs";
import { engineOf, engineOfAgent, guardKindOf, knownEngine, routerStatusPath } from "./engines.mjs";
import { checkAccessForEngine, readAccess } from "./access.mjs";
import { codexTokenPath, hasCodexToken, openCodexToken, writeCodexToken } from "./codex-token.mjs";
import { envPath, readBotToken, writeBotToken } from "./envfile.mjs";
import { CHAT_LOG_DIR, chatLogRoot, createChatLog } from "./chat-log.mjs";
import { canonical, getApproval, isEnrolled, readProjection, writeApproval } from "./guard.mjs";
import { TextError, messageOf, translator } from "./i18n.mjs";
import { moveAgentDir, relocateAgentDir } from "./agent-place.mjs";
import { configPath, stateDirOf } from "./paths.mjs";
import { readJsonOrDefault, writeFileAtomic } from "./fsutil.mjs";
import { undoJournal } from "./undo-journal.mjs";
import { pidAlive } from "./platform/processes.mjs";
import { MAIL_TIMER_ID, adapters, requestStart } from "./timers.mjs";
import { enqueueCommand, readFleetStatus, waitForCommandResult } from "./agent-status.mjs";
import { ownerChatOf } from "./owner-chat.mjs";
import { gatewayAgentModel } from "./provision.mjs";
import { forgetDeepseekAgent, recordDeepseekConsent } from "./deepseek.mjs";
import { readConfigForWrite } from "./model-server/index.mjs";

import { isMain } from "./platform/is-main.mjs";
import { codexUsesWindowsSandbox } from "./platform/codex-binary.mjs";
/** Вид агента в 2FA и в командах панели (таблица движков, engines.mjs). */
export { guardKindOf };
export const panelKeyOf = (agent) => `${engineOfAgent(agent).id}:${agent.id}`;
const labelOf = (engine) => engineOf(engine).label;

// Своё у каждого движка в каталоге агента (ownFiles таблицы) — уходит в previous-<движок>-<время>.
// Токен не уходит: он переписывается в формат нового движка и стирается в старом (файл с
// токеном открытым текстом в папке, которую читает песочница Codex, недопустим).
// Последних сообщений в письме новому движку — не больше; остальное он откроет историей чата.
export const HANDOVER_MESSAGES = 30;
export const HANDOVER_CHARS = 6000;

/** Жив ли агент: держит ли кто-то его бота (окно Claude, роутер чатов или мост Codex). */
export function agentAlive(stateDir, engine = "claude") {
  const alivePid = (file) => {
    if (!existsSync(file)) return false;
    let pid;
    try { pid = Number(String(readFileSync(file, "utf8")).trim()); } catch { return false; }
    return pidAlive(pid);
  };
  const caps = engineOf(engine);
  // Режим «сессия на чат»: канал держит роутер чатов, его pid — в status.json роутера.
  const routerStatus = routerStatusPath(stateDir, caps.id);
  if (caps.perChat && existsSync(routerStatus) && pidAlive(Number(readJsonOrDefault(routerStatus, null)?.pid))) return true;
  return alivePid(join(stateDir, ...caps.pidFile.split("/")));
}

/** Запись агента на новом движке: общие поля остаются, поля прежнего движка уходят. */
export function switchedRecord(agent, engine, { model, codex = {} } = {}) {
  // Движок назван явно: пустой или неизвестный — «движок … пока не поддерживается».
  const caps = knownEngine(engine);
  if (!caps) throw new TextError("registry.agent.engine_unsupported", { engine });
  if (agent.engine === engine) throw new TextError("registry.engine.same", { engine: caps.label });
  const defaultModel = String(model ?? "").trim() || defaultModelFor(engine);
  const issue = modelIssue(engine, defaultModel);
  if (issue) throw new TextError(issue.key, issue.params);
  // Поля, которые знают оба движка (chatRouting: адресат в группе, сторож петли), остаются:
  // их приведёт к виду нового движка normalizeConfig (у моста Codex режим всегда общий).
  // Поле на шкале движка (fieldScales: ступень рассуждения — по efforts) переносится, только если
  // шкала у нового движка та же: у другой то же слово значит другое, и движок начинает со своего
  // умолчания.
  const before = engineOfAgent(agent);
  const sameScale = (key) => {
    const scale = before.fieldScales[key];
    return !scale || (caps.fieldScales[key] === scale && before[scale].join() === caps[scale].join());
  };
  const drop = before.registryFields.filter((key) => !caps.registryFields.includes(key) || !sameScale(key));
  const kept = Object.fromEntries(Object.entries(agent).filter(([key]) => !drop.includes(key)));
  // Поля нового движка, заданные при смене (у Codex — ступень, песочница и т. д.).
  const extra = caps.harness === "codex" ? Object.fromEntries(caps.registryFields.filter((k) => codex[k] !== undefined).map((k) => [k, codex[k]])) : {};
  return { ...kept, ...extra, engine, defaultModel };
}

function botToken(agent, dir, env) {
  return engineOfAgent(agent).tokenStore === "codex-token" ? openCodexToken(dir, { env }) : readBotToken(dir);
}

const stamp = (now) => now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");

/**
 * Архив чата — туда, где его читает новый движок. Строки сообщений вперёд, правки и
 * реакции следом: свёртка (chat-log.mjs) сортирует по номеру, но правке нужно, чтобы
 * сообщение было уже прочитано. Зовётся, когда файлы прежнего движка уже отложены в aside:
 * архив Codex уехал туда вместе с state. → прежние файлы архива: они лишние, когда смена удалась.
 */
function mergeChatLog(journal, dir, aside, to) {
  const target = join(chatLogRoot(to, dir), CHAT_LOG_DIR);
  const merged = [];
  // Codex: копии переписки агентов прежде писались мимо state — забрать и их.
  const sources = [dir, aside].flatMap((root) => [join(root, CHAT_LOG_DIR), join(root, "state", CHAT_LOG_DIR)]).filter((s) => s !== target && existsSync(s));
  for (const source of sources) {
    for (const name of readdirSync(source).filter((n) => n.endsWith(".jsonl"))) {
      const lines = [readFileSync(join(source, name), "utf8"), existsSync(join(target, name)) ? readFileSync(join(target, name), "utf8") : ""]
        .join("\n").split(/\r?\n/).filter(Boolean);
      const parsed = lines.map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
      const ordered = [...parsed.filter((e) => !e.event), ...parsed.filter((e) => e.event)];
      journal.mkdir(target);
      journal.keep(join(target, name));
      writeFileAtomic(join(target, name), ordered.map((e) => JSON.stringify(e)).join("\n") + (ordered.length ? "\n" : ""));
      merged.push(join(source, name));
    }
  }
  return merged;
}

/** Правка записи агента в реестре: change(нынешняя запись) → новая. → сохранённая запись. */
function updateRecord(id, path, change) {
  const saved = updateRegistry((config) => {
    if (!config?.agents.some((a) => a.id === id)) throw new TextError("registry.agent.missing", { id });
    return { ...config, agents: config.agents.map((a) => (a.id === id ? change(a) : a)) };
  }, path);
  return saved.agents.find((a) => a.id === id);
}

/** Задания, которые прежний движок ставил себе сам: они в его формате, новый их не исполнит. */
function ownSchedules(engine, dir, now) {
  const read = (file) => readJsonOrDefault(file, null);
  const mine = (item) => item?.owner !== "panel-timers";
  if (engineOf(engine).harness === "codex") {
    const data = read(join(dir, "state", "schedule.json"));
    return [
      ...(data?.crons ?? []).filter(mine).map((c) => `${c.expression ?? ""}${c.timezone ? ` (${c.timezone})` : ""} — ${c.prompt ?? ""}`),
      ...(data?.wakeups ?? []).filter(mine).map((w) => `${w.runAt ?? ""} — ${w.prompt ?? ""}`),
    ];
  }
  const jobs = read(join(dir, "panel-schedule.json"))?.jobs;
  return (Array.isArray(jobs) ? jobs : [])
    .filter((j) => j.Recurring || (j.DueAt && Date.parse(j.DueAt) > now.getTime()))
    .map((j) => `${j.Cron || j.DueAt || ""} — ${j.Prompt ?? ""}`);
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** Письмо новому движку: всегда по-русски, как задания таймеров. */
export function handoverText({ from, to, recent, schedules, owner = "" }) {
  const t = translator("ru");
  const tail = recent.length > HANDOVER_CHARS ? `…\n${recent.slice(-HANDOVER_CHARS)}` : recent;
  return [
    t("registry.engine.handover.head", { from: labelOf(from), to: labelOf(to) }),
    // Без номера лички новый движок не знает, куда писать: сессия начата письмом панели, а не
    // сообщением из Telegram (22.12.2026 агент составил ответ и оставил его в консоли).
    ...(owner ? [t("registry.engine.handover.chat", { chat: owner })] : []),
    "",
    tail ? t("registry.engine.handover.recent") : t("registry.engine.handover.no_recent"),
    ...(tail ? [tail] : []),
    ...(schedules.length ? ["", t("registry.engine.handover.schedules"), ...schedules.map((s) => `- ${clip(s.replace(/\s+/g, " "), 300)}`)] : []),
    "",
    t("registry.engine.handover.task"),
  ].join("\n");
}

/**
 * Перенести остановленного агента на другой движок. Живой — отказ: перенос из-под
 * работающего бота разорвал бы ему файлы. → { agent, stateDir, approval, handover }
 */
export function switchAgentEngine(id, engine, { model, codex, consent = false, env = process.env, path = configPath(env), now = new Date(), alive = agentAlive, writeToken = writeCodexToken, readToken = botToken, platform = process.platform, runAcl = spawnSync } = {}) {
  const config = loadConfig(path);
  if (!config) throw new TextError("registry.provision.no_registry");
  const before = config.agents.find((a) => a.id === id);
  if (!before) throw new TextError("registry.agent.missing", { id });
  // На DeepSeek — только с галочкой согласия на этого агента (никогда молча).
  if (knownEngine(engine)?.modelServer) model = gatewayAgentModel(engine, model, { env, consent });
  const after = switchedRecord(before, engine, { model, codex });
  const from = stateDirOf(before, env);
  const to = stateDirOf(after, env);
  if (alive(from, before.engine)) throw new TextError("registry.engine.alive", { id });

  // Проверки до записи чего-либо.
  const access = readAccess(from, { engine: before.engine });
  checkAccessForEngine(engine, access);
  // Без спаривания (Codex) пустой список значит агента, которого никто не услышит.
  if (!access.allowFrom.length && !engineOf(engine).pairing) throw new TextError("registry.provision.codex_need_user");
  const token = readToken(before, from, env);
  if (!token) throw new TextError("registry.engine.no_token");
  const enrolled = isEnrolled(env);
  const approved = enrolled ? getApproval(env, guardKindOf(before.engine), id) : null;
  const wasApproved = Boolean(approved?.valid) && canonical(approved.projection) === canonical(readProjection(guardKindOf(before.engine), id, { env }).projection);
  const schedules = ownSchedules(before.engine, from, now);
  // Согласие DeepSeek пишется в настройку сервера моделей уже после переноса: занятая настройка
  // отказывает здесь, пока ничего не сдвинуто, а не посреди (перенос был бы, согласия — нет).
  readConfigForWrite(env);

  const journal = undoJournal();
  const codexToken = engineOf(engine).tokenStore === "codex-token";
  // Включённым агент становится вместе с записью нового движка (или возвратом прежнего);
  // включили его посреди переноса из другого места — останется включённым.
  const enabledAgain = (a) => a.enabled || before.enabled;
  let agent;
  let merged = [];
  try {
    // Выключен в реестре на время переноса: ни сон, ни таймер не поднимут прежний движок. Шаг
    // первый, поэтому возвращается последним — и только если вернулось всё остальное: агент без
    // своего каталога завёл бы на его месте пустой и остался бы без токена и списка доступа.
    updateRecord(id, path, (a) => ({ ...a, enabled: false }));
    journal.add(path, (failed) => { if (!failed.length) updateRecord(id, path, (a) => ({ ...a, enabled: enabledAgain(a) })); });
    // Токен в формате Codex — ещё на старом месте: шифрование отказывает чаще прочего, и тогда
    // не сдвинуто ничего.
    if (codexToken) {
      journal.keep(codexTokenPath(from, { env }));
      writeToken(from, token, { env });
    }

    if (from !== to) {
      if (existsSync(to)) {
        const old = `${to}.previous-${stamp(now)}`;
        moveAgentDir(to, old);
        journal.add(old, () => moveAgentDir(old, to));
      }
      relocateAgentDir(journal, from, to);
    }
    const aside = join(to, `previous-${before.engine}-${stamp(now)}`);
    for (const name of engineOf(before.engine).ownFiles) {
      if (existsSync(join(to, name))) journal.rename(join(to, name), join(aside, name));
    }
    merged = mergeChatLog(journal, to, aside, engine);
    if (codexToken) {
      journal.keep(envPath(to));
      rmSync(envPath(to), { force: true });
    } else {
      // Сначала закрыть каталог, потом писать в него токен открытым текстом.
      if (closeFromCodexSandboxes(to, { platform, run: runAcl })) journal.add(to, () => reopenToCodexSandboxes(to, { platform, run: runAcl }));
      journal.keep(envPath(to));
      writeBotToken(to, token);
      if (hasCodexToken(to, { env })) {
        journal.keep(codexTokenPath(to, { env }));
        rmSync(codexTokenPath(to, { env }), { force: true });
      }
      // Лаунчер Claude берёт модель реестра, model.txt — для консоли (provision.mjs, setAgentModel).
      journal.keep(join(to, "model.txt"));
      writeFileSync(join(to, "model.txt"), after.defaultModel, "ascii");
    }
    agent = updateRecord(id, path, (a) => {
      // Каталог уже на месте нового движка: сменили проект или движок из другого места — не поверх.
      if (a.engine !== before.engine || a.project !== before.project) throw new TextError("registry.config.conflict", { id });
      return { ...switchedRecord(a, engine, { model, codex }), enabled: enabledAgain(a) };
    });
  } catch (error) { journal.fail(error, { key: "registry.undo.agent_off", params: { id } }); }
  for (const file of merged) { try { rmSync(file, { force: true }); } catch { /* занят — лишняя копия архива: повтор свёртка сведёт по номеру сообщения */ } }
  // Согласие на DeepSeek — у агента на нём; ушёл с него — ключ шлюза ему больше не выдаётся.
  if (engineOf(engine).modelSource === "api") recordDeepseekConsent(id, { env, now });
  else forgetDeepseekAgent(id, { env });

  let approval = enrolled ? "needed" : "off";
  if (wasApproved) {
    const projection = readProjection(guardKindOf(engine), id, { env }).projection;
    if (canonical(projection) === canonical(approved.projection)) {
      writeApproval(env, guardKindOf(engine), id, projection, "engine-switch", now.getTime());
      approval = "carried";
    }
  }

  const owner = ownerChatOf(agent, env);
  const log = createChatLog({ fileFor: (chat) => join(chatLogRoot(engine, to), CHAT_LOG_DIR, `${chat}.jsonl`) });
  let recent = "";
  if (owner) { try { recent = String(log.page(owner, { limit: HANDOVER_MESSAGES }) ?? ""); } catch { recent = ""; } }
  const handover = handoverText({ from: before.engine, to: engine, recent, schedules, owner });
  return { agent, stateDir: to, approval, handover, enabled: agent.enabled, schedules: schedules.length };
}

/**
 * Windows: каталог агента Claude закрыт от песочниц Codex (в нём токен открытым текстом). Этот
 * запрет Codex ставит сам при подъёме своих агентов (isolation.mjs), а до их перезапуска
 * перенесённый из Codex каталог был бы им читаем — запрет ставится сразу, тем же видом.
 * Группы нет (Codex на машине не запускался) — закрывать не от кого.
 */
export function closeFromCodexSandboxes(dir, { platform = process.platform, run = spawnSync } = {}) {
  if (!codexUsesWindowsSandbox(platform)) return false;
  const result = run(windowsProgram("icacls.exe"), [dir, "/deny", "CodexSandboxUsers:(OI)(CI)(R)", "/Q"], { windowsHide: true, encoding: "utf8", timeout: 30_000 });
  return result.status === 0;
}

/** Возврат прежнего движка: снять этот же запрет, иначе мост Codex не прочёл бы своего каталога. */
function reopenToCodexSandboxes(dir, { platform, run }) {
  const result = run(windowsProgram("icacls.exe"), [dir, "/remove:d", "CodexSandboxUsers", "/Q"], { windowsHide: true, encoding: "utf8", timeout: 30_000 });
  if (result.status !== 0) throw new Error(`icacls: ${result.status ?? result.error?.message}`);
}

/** Письмо новому движку и подъём: проснётся, прочитает и напишет владельцу. */
export function deliverHandover(agent, text, { env = process.env, now = new Date(), wake = true } = {}) {
  const event = {
    id: `engine-${now.getTime()}`, agent: agent.id, timerId: MAIL_TIMER_ID, title: "Панель агентов",
    prompt: text, scheduledFor: now.toISOString(), createdAt: now.toISOString(),
  };
  adapters[engineOf(agent.engine).harness].deliver({ ...agent, stateDir: stateDirOf(agent, env) }, event, env);
  if (wake) requestStart(agent.id, env, now);
}

async function waitStopped(stateDir, engine, { alive, timeoutMs, stepMs = 500 }) {
  const deadline = Date.now() + timeoutMs;
  while (alive(stateDir, engine)) {
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return true;
}

/**
 * Целиком, как просит человек: остановить, если работает, перенести, вернуть включённым и
 * разбудить письмом. Агент, выключенный владельцем, остаётся выключенным: письмо ждёт его.
 */
export async function changeEngine(id, engine, { model, codex, consent = false, env = process.env, path = configPath(env), now = new Date(), alive = agentAlive, stopTimeoutMs = 60_000, ...rest } = {}) {
  const config = loadConfig(path);
  const before = config?.agents.find((a) => a.id === id);
  if (!before) throw new TextError("registry.agent.missing", { id });
  // На модель этой машины — только при включённом сервере моделей, и модель — его.
  if (knownEngine(engine)?.modelServer) model = gatewayAgentModel(engine, model, { env, consent });
  switchedRecord(before, engine, { model, codex }); // отказ до остановки
  const dir = stateDirOf(before, env);
  if (alive(dir, before.engine)) {
    if (!readFleetStatus(env).running) throw new TextError("registry.engine.alive", { id });
    const command = enqueueCommand(env, { action: "stop", target: panelKeyOf(before) });
    await waitForCommandResult(env, command, { timeoutMs: 10_000 });
    if (!(await waitStopped(dir, before.engine, { alive, timeoutMs: stopTimeoutMs }))) throw new TextError("registry.engine.alive", { id });
  }
  const result = switchAgentEngine(id, engine, { model, codex, consent, env, path, now, alive, ...rest });
  deliverHandover(result.agent, result.handover, { env, now, wake: result.enabled });
  return result;
}

/** Итог для человека на языке t. */
export function changeEngineText(result, t = translator("ru")) {
  return [
    t("registry.engine.done", { name: result.agent.purpose, engine: labelOf(result.agent.engine), model: result.agent.defaultModel }),
    ...(result.approval === "off" ? [] : [t(`registry.engine.approval.${result.approval}`)]),
  ].join(" ");
}

// node console-core/engine-switch.mjs <id> <движок> [--model <модель>] — на DeepSeek только из веб-панели (галочка согласия на агента)
if (isMain(import.meta.url)) {
  const [id, engine, ...args] = process.argv.slice(2);
  const at = args.indexOf("--model");
  const t = translator("ru");
  changeEngine(id, engine, { model: at >= 0 ? args[at + 1] : undefined })
    .then((result) => { console.log(changeEngineText(result, t)); })
    .catch((error) => { console.error(messageOf(error, t)); process.exitCode = 1; });
}
