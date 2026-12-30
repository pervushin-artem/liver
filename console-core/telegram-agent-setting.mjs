// Настройки агента из Telegram: /model (модель) и /effort (ступень рассуждения) в меню бота у
// владельца (docs/ЧАТЫ.md, «Команды владельца в Telegram»). Кто может и разбор входящего —
// console-core/telegram-commands.mjs; кнопки и их срок — console-core/telegram-command-base.mjs.
//
// Варианты — из данных движка, а не по его имени: модели — по полю modelSource
// (console-core/engine-models.mjs), ступени — шкала efforts из console-core/engines.json. Выбор
// меняет реестр так же, как веб-панель (setAgentModel / setAgentEffort из provision.mjs, с той же
// проверкой ядра) и пишется в историю агента. Новое значение действует со следующего запуска,
// поэтому бот сразу предлагает «Перезапустить сейчас» — тот же перезапуск, что /restart.
// Разговор при этом не теряется ни у одного движка: Claude продолжает свою сессию (--resume),
// мост Codex — свой поток, модель и ступень у него задаются на каждый ход.
//
// Модуль грузится при первой такой команде, а не при запуске приёмника: реестр, каталоги
// моделей и сервер моделей плагину Claude без неё не нужны.
import { recordEvent } from "./agent-history.mjs";
import { configPath } from "./paths.mjs";
import { loadConfig } from "./config.mjs";
import { modelChoices, modelLabelOf } from "./engine-models.mjs";
import { engineOf } from "./engines.mjs";
import { messageOf } from "./i18n.mjs";
import { setAgentEffort, setAgentModel } from "./provision.mjs";
import { callbackData, newToken } from "./telegram-command-base.mjs";

/** Больше вариантов кнопками не показывается: остальное — в веб-панели. */
const MAX_CHOICES = 24;
const CANCEL = "x";

const effortLabel = (t, id) => (id ? t(`codex.effort_level.${id}`) : t("agent.effort_default"));

/**
 * Что меняет команда. choices — варианты движка ({ id, label }), current — значение агента,
 * apply — запись в реестр; history — событие истории агента (agent-history.mjs); absent — у
 * движка этой настройки нет вовсе (ответ agent_setting.telegram.<имя>_none).
 */
const SETTINGS = Object.freeze({
  model: {
    choices: (agent, { env }) => modelChoices(agent.engine, env),
    current: (agent) => agent.defaultModel,
    label: (agent, id, { choices }) => modelLabelOf(agent.engine, id, choices),
    apply: (id, value, env) => setAgentModel(id, value, { env }),
    history: (id, from, to, env) => recordEvent(id, "model", { from, to }, { env }),
  },
  effort: {
    // «По умолчанию» — у движка без своей ступени по умолчанию (Claude): тогда флага нет вовсе.
    choices: (agent, { t }) => {
      const caps = engineOf(agent.engine);
      const ids = caps.efforts.length && caps.defaultEffort === null ? ["", ...caps.efforts] : caps.efforts;
      return ids.map((id) => ({ id, label: effortLabel(t, id) }));
    },
    current: (agent) => agent.effort ?? "",
    absent: (caps) => caps.efforts.length === 0,
    label: (_agent, id, { t }) => effortLabel(t, id),
    apply: (id, value, env) => setAgentEffort(id, value, { env }),
    history: (id, _from, _to, env) => recordEvent(id, "settings", { fields: ["effort"] }, { env }),
  },
});

/**
 * Команда /model или /effort одного бота (name). ctx — от telegram-commands.mjs: агент, store
 * (запрос с кнопками), say и t, offerRestart — предложение перезапуска (telegram-restart.mjs).
 */
export function createSettingCommand({ env, agentId, t, say, store, confirmMs, now, log, edit, quiet, offerRestart }, name) {
  const setting = SETTINGS[name];
  if (!setting) throw new Error(`нет такой настройки агента: ${name}`);

  function agentRecord() {
    const agent = loadConfig(configPath(env))?.agents.find((a) => a.id === agentId);
    return agent ?? null;
  }
  const view = (agent) => {
    const choices = setting.choices(agent, { env, t }).slice(0, MAX_CHOICES);
    const current = setting.current(agent);
    return { choices, current, currentLabel: setting.label(agent, current, { choices, t }) };
  };

  /** /model, /effort: показать нынешнее значение и варианты (кто может — уже решено). */
  async function start(message, reply) {
    const agent = agentRecord();
    if (!agent) { await reply(say(t("agent_setting.telegram.no_agent"))); return; }
    const caps = engineOf(agent.engine);
    const { choices, current, currentLabel } = view(agent);
    if (setting.absent?.(caps)) { await reply(say(t(`agent_setting.telegram.${name}_none`, { engine: caps.label }))); return; }
    if (choices.length < 2) { await reply(say(t(`agent_setting.telegram.${name}_only`, { current: currentLabel, engine: caps.label }))); return; }
    const previous = store.read();
    if (previous) {
      const old = store.take(previous.token);
      if (old) await edit(old, old.expired ?? say(t("agent_setting.telegram.expired", { command: `/${name}` }))).catch(quiet("прежние кнопки не сняты"));
    }
    const token = newToken();
    const buttons = choices.map((c, i) => ({ text: c.id === current ? `✓ ${c.label}` : c.label, callback_data: callbackData(name, String(i), token) }));
    const rows = [];
    for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
    rows.push([{ text: t("agent_setting.telegram.cancel"), callback_data: callbackData(name, CANCEL, token) }]);
    const sent = await reply(say(t(`agent_setting.telegram.${name}_ask`, { current: currentLabel, minutes: Math.round(confirmMs / 60_000) })), { reply_markup: { inline_keyboard: rows } });
    const messageId = Number(sent?.message_id);
    if (!Number.isSafeInteger(messageId)) { log("Telegram не вернул номер сообщения с кнопками — запроса нет"); return; }
    const record = {
      version: 1, token, chatId: String(message.chat.id), messageId, state: "asked", askedAt: now(), expiresAt: now() + confirmMs,
      choices: choices.map((c) => c.id), expired: say(t("agent_setting.telegram.expired", { command: `/${name}` })),
    };
    store.write(record);
    store.arm(record);
  }

  /** Нажатие действующей кнопки (ключ, чат, сообщение и срок уже проверены). */
  async function press(choice, record, answer) {
    const taken = store.take(record.token); // одноразово: второе нажатие уже ничего не найдёт
    if (!taken) { await answer(t("telegram.command.stale")); return; }
    await answer();
    if (choice === CANCEL) { await edit(taken, say(t("agent_setting.telegram.cancelled"))).catch(quiet("отмена не показана")); return; }
    const value = /^\d{1,2}$/.test(choice) && Array.isArray(taken.choices) ? taken.choices[Number(choice)] : undefined;
    const agent = agentRecord();
    // Вариант сверяется с нынешним списком движка: запрос мог пережить смену движка или каталога.
    const fresh = agent ? view(agent) : null;
    if (typeof value !== "string" || !fresh || !fresh.choices.some((c) => c.id === value)) {
      await edit(taken, say(t("agent_setting.telegram.gone", { command: `/${name}` }))).catch(quiet("отказ не показан"));
      return;
    }
    const to = setting.label(agent, value, { choices: fresh.choices, t });
    if (value === fresh.current) { await edit(taken, say(t("agent_setting.telegram.same", { value: to }))).catch(quiet("итог не показан")); return; }
    try { setting.apply(agentId, value, env); } catch (error) {
      log(`${name}: не записано: ${error?.message ?? error}`);
      await edit(taken, say(t("agent_setting.telegram.failed", { reason: messageOf(error, t) }))).catch(quiet("отказ не показан"));
      return;
    }
    try { setting.history(agentId, fresh.current, value, env); } catch (error) { quiet("история агента не записана")(error); }
    log(`${name}: владелец выбрал ${value || "умолчание"}`);
    const prefix = say(t(`agent_setting.telegram.${name}_set`, { from: fresh.currentLabel, to }));
    let offered = false;
    try { offered = await offerRestart(taken, prefix); } catch (error) { quiet("перезапуск не предложен")(error); }
    if (!offered) await edit(taken, prefix).catch(quiet("итог не показан"));
  }

  return { start, press };
}
