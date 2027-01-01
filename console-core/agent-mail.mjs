// Переписка агентов панели (просьба владельца 08.12.2026: «агенты должны общаться друг с
// другом, согласовывать»; 24.12.2026 — любой агент любому, из любого проекта).
//
// Агент Claude пишет коллеге командой таймеров панели — она уже разрешена ему в обоих
// режимах чатов, и новых прав не нужно (агент Codex — инструментом моста AgentMessage,
// codex-bridge/agent-message-tool.mjs):
//   node ".../timers.mjs" --home "<дом>" send --to <агент> --text "<текст>"
//   node ".../timers.mjs" --home "<дом>" agents            — кому можно написать (все агенты панели)
//
// Доставка — тем же путём, что срабатывание таймера: подписанное событие в очередь
// агента-получателя (timers\inbox\<id>\), откуда его берёт слушатель сессии Claude
// (хук asyncRewake), роутер чатов (в личку владельца) или мост Codex (разовое
// пробуждение). Спящего получателя панель будит. Событие отличает timerId "mail";
// текст для агента в нём готов (formatPrompt отдаёт его как есть).
//
// Границы: только агент панели (любому другому агенту панели, кроме изолированных
// проектов: агентам проекта с «только свои файлы» другие проекты не пишут, и они другим
// тоже — projectClosed в isolation.mjs); сессия чужого чата
// (не лички владельца) писать не может; не больше MAIL_LIMITS.perHour сообщений в час
// от одного агента — два агента не зациклятся в вечной переписке; счёт, доставка
// и запись — под замком отправителя, предел держится и у писем, отправленных разом. Коллега — не
// владелец: это сказано в самом сообщении. Каждое сообщение пишется в журнал
// timers\mail.jsonl (каталог консоли агентам закрыт), а владелец видит его в Telegram в
// чатах обоих агентов: отправители зовут sendAgentMessageShown (agent-mail-copy.mjs).
// Письмо агента общего режима, написанное, когда рядом писали не владельцы
// (foreign-log.mjs), получатель видит со строкой происхождения сразу под заголовком.

import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { loadConfig } from "./config.mjs";
import { engineOf, knownEngine } from "./engines.mjs";
import { TextError, translator } from "./i18n.mjs";
import { configPath, consoleHome } from "./paths.mjs";
import { timerCommand } from "./agent-session.mjs";
import { withFileLock } from "./file-lock.mjs";
import { foreignOrigin, hasForeign, provenanceLine } from "./foreign-log.mjs";
import { appendLog, linesFromEnd } from "./log-file.mjs";
import { projectClosed } from "./isolation.mjs";
import { MAIL_TIMER_ID, adapters, callerFromEnv, requestStart, resolveAgent, timersDir } from "./timers.mjs";

export const MAIL_LIMITS = Object.freeze({ maxText: 4000, perHour: 30 });

export function mailLogFile(env = process.env) { return join(timersDir(env), "mail.jsonl"); }

function projectName(config, id) {
  return config?.projects?.find((p) => p.id === id)?.name || id;
}

function senderOf(caller, env) {
  if (caller.kind !== "agent") throw new TextError("mail.error.not_agent");
  // Сессия группы или чужого чата работает на них, а не на владельца — коллегам она не пишет.
  if (caller.chat && !caller.chatOwner) throw new TextError("mail.error.foreign_chat");
  const from = resolveAgent(caller.agentId, env);
  if (!from) throw new TextError("mail.error.no_agent", { id: caller.agentId });
  return from;
}

function cleanText(value) {
  const text = String(value ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim();
  if (!text) throw new TextError("mail.error.text_empty");
  if (text.length > MAIL_LIMITS.maxText) throw new TextError("mail.error.text_too_long", { max: MAIL_LIMITS.maxText });
  return text;
}

// Письма — до 4000 знаков, поэтому части журнала крупнее обычных: на диске до 15 МБ, и час самой
// бурной переписки заведомо в них помещается (по нему считается предел писем в час).
const MAIL_LOG = Object.freeze({ maxBytes: 5 * 1024 * 1024, keep: 2 });

/** Дописать запись в журнал переписки; прежние части — mail.jsonl.1 и .2. */
export function recordMail(env, entry) { appendLog(mailLogFile(env), `${JSON.stringify(entry)}\n`, MAIL_LOG); }

/** Записи журнала от последней к первой: читается столько, сколько взял вызывающий. */
function* newestMail(env) {
  for (const line of linesFromEnd(mailLogFile(env), { keep: MAIL_LOG.keep })) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; } // оборванная строка
    if (entry) yield entry;
  }
}

/** Сколько писем агент отправил позже since (мс). Журнал только дописывается — дальше первого письма старше since не читаем. */
export function mailSentSince(agentId, since, env = process.env) {
  let sent = 0;
  try {
    for (const m of newestMail(env)) {
      if (!m.from) continue; // отметка о копии владельцу, не письмо
      if (Date.parse(m.at) <= since) break;
      if (m.from === agentId) sent++;
    }
  } catch { /* журнал занят — письмо важнее счёта */ }
  return sent;
}

/**
 * Кому агент может написать: всем агентам панели, кроме закрытых изоляцией проектов, свой
 * проект — первым. Роль видна только у коллег по проекту: роль агента другого проекта — его
 * дело, о ней хватит имени и проекта.
 */
export function listColleagues({ env = process.env, caller = callerFromEnv(env) } = {}) {
  const from = senderOf(caller, env);
  const config = loadConfig(configPath(env));
  const agents = (config?.agents ?? []).filter((a) => a.id !== from.id && !projectClosed(config, from.project, a.project))
    .map((a) => {
      const sameProject = Boolean(from.project) && a.project === from.project;
      return {
        id: a.id, name: a.purpose || a.id, role: sameProject ? a.role || "" : "", engine: a.engine || "claude",
        enabled: a.enabled !== false, project: a.project || "", projectName: projectName(config, a.project), sameProject,
      };
    })
    .sort((a, b) => Number(b.sameProject) - Number(a.sameProject));
  return { project: from.project, projectName: projectName(config, from.project), agents };
}

/** Строка списка: id, имя, роль коллеги или проект чужого агента, выключен ли. */
export function colleagueLine(a, t = translator("ru"), gap = "  ") {
  const about = a.sameProject ? (a.role ? ` — ${a.role}` : "") : ` — ${t("mail.list.project", { project: a.projectName })}`;
  return `${a.id}${gap}«${a.name}»${about}${a.enabled ? "" : ` (${t("mail.list.off")})`}`;
}

/** Текст, который увидит получатель. Всегда по-русски, как и задание таймера. */
export function mailPrompt({ from, to, projectTitle, text, home, platform = process.platform, origin = null }) {
  const t = translator("ru");
  // Ответ — командой таймеров панели там, где у движка она есть (timerCli), иначе инструментом моста.
  const rules = engineOf(to.engine).timerCli
    ? t("mail.agent_prompt.rules", { command: timerCommand({ home, platform }), id: from.id })
    : t("mail.agent_prompt.rules_codex", { id: from.id });
  const head = from.project && from.project === to.project ? "mail.agent_prompt.head" : "mail.agent_prompt.head_other";
  // Письмо агента на слабой модели (trust weak, PLAN 1.5) — данные с пометкой источника, не поручение.
  const weak = knownEngine(from.engine)?.trust === "weak" ? [t("mail.agent_prompt.weak_source", { name: from.purpose })] : [];
  const provenance = provenanceLine(origin, "mail", t);
  return [t(head, { name: from.purpose, id: from.id, project: projectTitle }), ...(provenance ? [provenance] : []), ...weak, "", text, "", rules].join("\n");
}

/**
 * Отправить сообщение другому агенту панели — своего проекта или любого другого.
 * → { status: "delivered"|"queued"|"waking"|"offline", text, to }
 */
export function sendAgentMessage({ to: toId, text: rawText }, { env = process.env, caller = callerFromEnv(env), now = new Date(), adapterSet = adapters, platform = process.platform, origin } = {}) {
  const from = senderOf(caller, env);
  const marked = origin === undefined ? foreignOrigin(from.id, { env, now }) : origin;
  const to = resolveAgent(String(toId ?? "").trim(), env);
  if (!to) throw new TextError("mail.error.no_agent", { id: String(toId ?? "") });
  if (to.id === from.id) throw new TextError("mail.error.self");
  const config = loadConfig(configPath(env));
  if (config && projectClosed(config, from.project, to.project)) throw new TextError("mail.error.isolated", { id: to.id });
  if (!to.enabled) throw new TextError("mail.error.disabled", { id: to.id });
  const text = cleanText(rawText);
  const adapter = adapterSet[knownEngine(to.engine)?.harness ?? to.engine]; // адаптер — ведущего: local доставляется как Codex
  if (!adapter) throw new TextError("mail.error.no_agent", { id: to.id });
  const event = {
    id: `mail-${now.getTime()}-${randomBytes(3).toString("hex")}`,
    agent: to.id, timerId: MAIL_TIMER_ID, title: from.purpose,
    prompt: mailPrompt({ from, to, projectTitle: projectName(config, from.project), text, home: consoleHome(env), platform, origin: marked }),
    scheduledFor: now.toISOString(), createdAt: now.toISOString(),
  };
  const where = adapter.status(to, env, now);
  // Очередь ящика панели (timerInbox) — «в очереди», расписание моста — «передано».
  const status = where.state === "sleeping" ? "waking"
    : where.state === "offline" ? "offline"
      : engineOf(to.engine).timerInbox ? "queued" : "delivered";

  // Счёт за час, доставка и запись — одним делом: два письма одного агента разом (несколько сессий
  // чатов, команды подряд) иначе оба увидели бы место в пределе. Предел — у отправителя, и замок его же:
  // другие агенты не ждут.
  withFileLock(join(timersDir(env), `mail-${from.id}.lock`), () => {
    if (mailSentSince(from.id, now.getTime() - 60 * 60_000, env) >= MAIL_LIMITS.perHour) throw new TextError("mail.error.rate", { max: MAIL_LIMITS.perHour });
    adapter.deliver(to, event, env);
    if (status === "waking") requestStart(to.id, env, now);
    recordMail(env, { at: now.toISOString(), id: event.id, project: from.project, from: from.id, to: to.id, status, text, ...(hasForeign(marked) ? { origin: marked } : {}) });
  }, { busy: () => new TextError("mail.error.busy") });
  return { status, from: from.id, to: to.id, name: to.purpose, text, eventId: event.id };
}

export function mailResultText(result, t = translator("ru")) {
  const hidden = (result.hidden ?? []).map((h) => `«${h.name}»`).join(", ");
  return [t(`mail.result.${result.status}`, { name: result.name }), ...(hidden ? [t("mail.result.hidden", { names: hidden })] : [])].join(". ");
}
