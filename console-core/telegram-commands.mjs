// Команды владельца в меню бота: /restart, /model, /effort, /liver (docs/ЧАТЫ.md, «Команды владельца в
// Telegram»). Исполняет панель, а не модель агента: приёмник Telegram (мост Codex, плагин Claude
// общего режима, роутер чатов) узнаёт команду раньше агента и отдаёт её сюда вместе с нажатиями
// кнопок и своим вызовом Bot API. Приёмник знает только этот модуль: новая команда — строка
// PANEL_COMMANDS и свой модуль, без правок в приёмниках.
//
// Кто может, разбор и одноразовые кнопки со сроком — console-core/telegram-command-base.mjs.
// Группа и другие люди получают короткий отказ (в группе — не чаще раза в 10 минут на все
// команды), чат, которому бот не отвечает вовсе, — тишину.
import { join } from "node:path";

import { engineOf } from "./engines.mjs";
import { StaleCodeError, lazyImport } from "./lazy-import.mjs";
import { serviceText } from "./service-text.mjs";
import {
  CALLBACK_PREFIX, CONFIRM_MS, GROUP_REFUSAL_MS, LIVER_FILE, commandNameOf, commandOwnerOf, commandTargetOf, commandTranslator, commandVerdict,
  createButtonStore, parseCallback,
} from "./telegram-command-base.mjs";
import { sameSecret } from "./signature.mjs";
import { RESTART_FILE, RESTART_RESULT_MS, createRestartCommand } from "./telegram-restart.mjs";

// Настройки агента — отдельным модулем и только при первой такой команде (реестр, каталоги моделей).
const setting = (name) => async (ctx) => (await lazyImport(() => import("./telegram-agent-setting.mjs"), { t: ctx.t, log: ctx.log })).createSettingCommand(ctx, name);

// Управление самой панелью — тоже отложенно.
const liver = async (ctx) => (await lazyImport(() => import("./telegram-liver.mjs"), { t: ctx.t, log: ctx.log })).createLiverCommand(ctx);

/**
 * Команды по порядку меню. file — запрос с кнопками в каталоге состояния бота; refusal — отказ
 * не владельцу; expired — текст, когда срок кнопок вышел; available(caps) — есть ли у движка то, что
 * команда меняет: по нему и пункт меню бота, и ответ «у этого движка такого нет» (набрать команду
 * можно всегда).
 */
export const PANEL_COMMANDS = Object.freeze([
  { name: "restart", file: RESTART_FILE, refusal: "restart.telegram.owner_only", expired: "restart.telegram.expired", available: () => true },
  { name: "model", file: "panel-model.json", refusal: "agent_setting.telegram.owner_only", expired: "agent_setting.telegram.expired", available: () => true, create: setting("model") },
  { name: "effort", file: "panel-effort.json", refusal: "agent_setting.telegram.owner_only", expired: "agent_setting.telegram.expired", available: (caps) => caps.efforts.length > 0, create: setting("effort") },
  { name: "liver", file: LIVER_FILE, refusal: "liver.telegram.owner_only", expired: "liver.telegram.expired", available: () => true, create: liver },
]);
const NAMES = Object.freeze(PANEL_COMMANDS.map((c) => c.name));
const BY_NAME = new Map(PANEL_COMMANDS.map((c) => [c.name, c]));

/** Сообщение — команда владельца этому боту (botUsername — имя бота: с чужим именем — не наша). */
export const isPanelCommand = (message, botUsername = "") => Boolean(commandNameOf(message, NAMES, botUsername));

/**
 * Команды одного бота. call(method, payload) — вызов Bot API, ответ — result; agent — { engine, id }
 * (по умолчанию из окружения лаунчера); ownerOf() — id владельца. Не агент реестра — null.
 */
export function createPanelCommands({
  stateDir, call, env = process.env, agent = { engine: env.AGENT_CONSOLE_ENGINE, id: env.AGENT_CONSOLE_AGENT_ID },
  ownerOf = () => commandOwnerOf(agent, env), t = commandTranslator(env), log = () => {}, now = Date.now,
  confirmMs = CONFIRM_MS, resultMs = RESTART_RESULT_MS, stepMs,
}) {
  const target = commandTargetOf(agent);
  if (!target || !stateDir) return null;
  const agentId = String(agent.id).trim();
  const caps = engineOf(target.slice(0, target.indexOf(":")));
  const groupRefused = new Map(); // чат группы → когда отказали

  const owner = () => {
    try { const id = String(ownerOf() ?? ""); return /^\d{1,20}$/.test(id) ? id : ""; } catch { return ""; } // не узнали — никого
  };
  const tn = (key, params = {}) => t(key, { name: agentId, ...params });
  const say = (text) => serviceText(text, t);
  const loadFailure = (error) => (error instanceof StaleCodeError ? error.message : tn("telegram.command.failed"));
  const quiet = (what) => (error) => log(`команды: ${what}: ${error?.message ?? error}`);
  const edit = (record, text) => call("editMessageText", { chat_id: record.chatId, message_id: record.messageId, text });
  const stores = new Map(PANEL_COMMANDS.map((c) => [c.name, createButtonStore({
    file: join(stateDir, c.file), now, log: (m) => log(`команды: /${c.name}: ${m}`),
    onExpire: (record) => edit(record, record.expired ?? say(tn(c.expired, { command: `/${c.name}` }))).catch(quiet("срок не показан")),
  })]));
  const ctx = (name) => ({ env, agentId, target, t: tn, say, call, log: (m) => log(`команды: /${name}: ${m}`), now, store: stores.get(name), confirmMs, edit, quiet, resultMs, ...(stepMs ? { stepMs } : {}) });

  const restart = createRestartCommand(ctx("restart"));
  const handlers = new Map([["restart", Promise.resolve(restart)]]);
  function handler(name) {
    if (!handlers.has(name)) {
      const entry = BY_NAME.get(name);
      const pending = entry.create({ ...ctx(name), available: entry.available, offerRestart: restart.offer });
      pending.catch(() => handlers.delete(name)); // не загрузился — при следующей команде попробовать снова
      handlers.set(name, pending);
    }
    return handlers.get(name);
  }

  /** Команда владельца: исполнить или отказать. known — чат открыт этому боту. */
  async function command(message, { known = false } = {}) {
    const name = commandNameOf(message, NAMES, null);
    if (!name) return;
    const chat = message?.chat ?? {};
    const verdict = commandVerdict({ chatType: chat.type, chatId: chat.id, senderId: message?.from?.id, ownerId: owner(), known });
    if (verdict === "drop") { log(`команды: /${name} из чата ${chat.id} — чат боту не открыт, без ответа`); return; }
    const reply = (text, extra = {}) => call("sendMessage", {
      chat_id: String(chat.id), text, reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true }, ...extra,
    });
    if (verdict !== "ask") {
      log(`команды: /${name} от ${message?.from?.id} (${verdict}) — отказ`);
      if (verdict === "group") {
        const at = groupRefused.get(String(chat.id));
        if (at !== undefined && now() - at < GROUP_REFUSAL_MS) return;
        for (const [id, when] of groupRefused) if (now() - when >= GROUP_REFUSAL_MS) groupRefused.delete(id);
        groupRefused.set(String(chat.id), now());
      }
      await reply(say(tn(BY_NAME.get(name).refusal)));
      return;
    }
    let run;
    try { run = await handler(name); } catch (error) {
      log(`команды: /${name} не загрузилась: ${error?.message ?? error}`);
      await reply(say(loadFailure(error)));
      return;
    }
    await run.start(message, reply);
  }

  const askedOn = (msg) => [...stores.values()].some((s) => {
    const r = s.read();
    return r?.state === "asked" && r.chatId === String(msg.chat.id) && r.messageId === Number(msg.message_id);
  });

  /** Нажатие кнопки этих команд (isCallback). */
  async function callback(query) {
    const answer = (text = "") => call("answerCallbackQuery", { callback_query_id: query.id, ...(text ? { text } : {}) }).catch(quiet("ответ на кнопку"));
    const parsed = parseCallback(query?.data);
    const msg = query?.message;
    const ownerId = owner();
    if (!parsed || !BY_NAME.has(parsed.name) || !ownerId || String(query?.from?.id ?? "") !== ownerId || msg?.chat?.type !== "private" || String(msg.chat.id) !== ownerId) {
      log(`команды: кнопка от ${query?.from?.id} в чате ${msg?.chat?.id} отклонена — не владелец, не его личка или не наша кнопка`);
      await answer(tn("telegram.command.owner_only_short"));
      return;
    }
    const { name, choice, token } = parsed;
    const entry = BY_NAME.get(name);
    const store = stores.get(name);
    const record = store.read();
    const current = record?.state === "asked" && sameSecret(record.token, token) && record.chatId === String(msg.chat.id) && record.messageId === Number(msg.message_id);
    if (!current || !(now() < record.expiresAt)) {
      // Нажатие, которое Telegram отдал ещё раз новому процессу после перезапуска, — без слов.
      const redelivered = !record && Number(msg.date) * 1000 < now() - confirmMs;
      await answer(redelivered ? "" : tn("telegram.command.stale"));
      const taken = current ? store.take(token) : null;
      if (taken) await edit(taken, taken.expired ?? say(tn(entry.expired, { command: `/${name}` }))).catch(quiet("срок не показан"));
      // Старое сообщение с кнопками: снять их, чтобы не нажимали снова. Если на этом сообщении уже
      // другой запрос (выбор модели стал предложением перезапуска), его кнопки остаются.
      else if (!current && !askedOn(msg)) await call("editMessageReplyMarkup", { chat_id: String(msg.chat.id), message_id: msg.message_id, reply_markup: { inline_keyboard: [] } }).catch(quiet("старые кнопки не сняты"));
      return;
    }
    store.disarm();
    let run;
    try { run = await handler(name); } catch (error) {
      log(`команды: /${name} не загрузилась: ${error?.message ?? error}`);
      await answer(loadFailure(error));
      return;
    }
    await run.press(choice, record, answer);
  }

  /**
   * Новый процесс: итог отданного прежним и сроки открытых кнопок; ради одних сроков команда не грузится.
   * only — только эти команды (планировщик на паузе отвечает лишь за /liver).
   */
  async function resume({ only = NAMES } = {}) {
    await Promise.all([...stores].filter(([name]) => only.includes(name)).map(async ([name, store]) => {
      if (name === "restart") { await restart.resume(); return; }
      const record = store.read();
      if (!record || await store.resumeAsked(record)) return;
      const run = ["starting", "queued"].includes(record.state) ? await handler(name) : null;
      if (run?.resume) await run.resume(record);
      else store.take(record.token); // вид неизвестен — убрать
    }));
  }

  /**
   * Меню бота у владельца: свои команды приёмника и команды панели (область — его личка); only —
   * только эти команды панели (приёмник передаёт не все).
   */
  async function menu(names = [], { only = NAMES } = {}) {
    const ownerId = owner();
    if (!ownerId) return false;
    const own = PANEL_COMMANDS.filter((c) => only.includes(c.name) && c.available(caps)).map((c) => c.name);
    const commands = [...new Set([...names, ...own])].map((command) => ({ command, description: t(`telegram.menu.${command}`) }));
    await call("setMyCommands", { commands, scope: { type: "chat", chat_id: ownerId } });
    return true;
  }

  return {
    names: NAMES, command, callback, resume, menu,
    isCommand: (message, botUsername = "") => isPanelCommand(message, botUsername),
    isCallback: (query) => String(query?.data ?? "").startsWith(CALLBACK_PREFIX),
  };
}
