// Перезапуск агента из Telegram: команда /restart в меню бота (docs/ЧАТЫ.md, «Перезапуск из
// Telegram»).
//
// Просьба владельца (30.12.2026): перезапустить зависшего агента с телефона. Исполняет панель, а
// не модель агента: приёмник Telegram (мост Codex, плагин Claude общего режима, роутер чатов)
// узнаёт команду раньше агента, спрашивает подтверждение кнопками и отдаёт действие «restart»
// супервизору той же очередью команд, что веб-панель (enqueueCommand, runtime/commands/). Агенту
// команда не передаётся, поэтому работает и тогда, когда агент завис.
//
// Кто может: только владелец (restartOwnerOf: id из 2FA, без неё — единственный человек списка
// доступа, как у копий писем агентов) и только в своей личке с ботом. Группа и другие люди
// получают короткий отказ, чат, которому бот не отвечает вовсе, — тишину. Кнопка принимается только
// от владельца, в его личке, на том самом сообщении, с одноразовым ключом и пока не вышел срок.
//
// Перезапуск снимает и процесс, который спрашивал. Поэтому запрос лежит файлом в каталоге
// состояния бота (RESTART_FILE): итог сообщает уже новый процесс (resume), прочитав ответ
// супервизора. Сообщает ровно один из них: запрос забирается переименованием файла (take).
import { randomBytes, timingSafeEqual } from "node:crypto";
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";

import { enqueueCommand, parseAgentKey, readCommandResult, readFleetStatus } from "./agent-status.mjs";
import { ENGINES } from "./engines.mjs";
import { readJsonOptional, readJsonState, writeFileAtomic } from "./fsutil.mjs";
import { isEnrolled, readTotpConfig } from "./guard.mjs";
import { FALLBACK, messageOf, readLanguage, translator } from "./i18n.mjs";
import { ownerChatOf } from "./owner-chat.mjs";
import { serviceText } from "./service-text.mjs";

export const RESTART_COMMAND = "restart";
/** Сколько действуют кнопки подтверждения. */
export const RESTART_CONFIRM_MS = 2 * 60_000;
/** Отказ в одной группе — не чаще раза в этот срок: участники не засыплют чат ответами бота. */
const GROUP_REFUSAL_MS = 10 * 60_000;
/** Сколько ждать ответа супервизора после «Перезапустить»; дольше — «служба не ответила». */
export const RESTART_RESULT_MS = 3 * 60_000;
/** Запрос в каталоге состояния бота: переживает перезапуск процесса, который спрашивал. */
export const RESTART_FILE = "panel-restart.json";
const RESULT_STEP_MS = 1000;
const CALLBACK_PREFIX = "lvr-restart";
const CALLBACK_RE = /^lvr-restart:(yes|no):([A-Za-z0-9_-]{16})$/;
const COMMAND_RE = /^\/restart(?:@([A-Za-z0-9_]{1,64}))?(?:\s|$)/;
const ID_RE = /^\d{1,20}$/;

/** Тексты на языке панели: от лаунчера (AGENT_CONSOLE_LANG, у плагина), иначе из настроек. */
export function restartTranslator(env = process.env) {
  return translator(String(env.AGENT_CONSOLE_LANG ?? "").trim() || readLanguage(env) || FALLBACK);
}

/** Ключ агента для команды супервизору («движок:id»); не агент реестра — "" (перезапуска нет). */
export function restartTargetOf({ engine, id } = {}) {
  const parsed = parseAgentKey(`${String(engine ?? "").trim()}:${String(id ?? "").trim()}`);
  return parsed && ENGINES.includes(parsed.kind) ? `${parsed.kind}:${parsed.name}` : "";
}

/** Владелец агента: id из 2FA; без 2FA — единственный человек списка доступа (ownerChatOf). */
export function restartOwnerOf(agent, env = process.env) {
  try {
    const owner = isEnrolled(env) ? String(readTotpConfig(env)?.ownerUserId ?? "") : ownerChatOf(agent, env);
    return ID_RE.test(owner) ? owner : "";
  } catch { return ""; } // реестр или 2FA не читаются — владельца не знаем, перезапуска нет
}

/**
 * Сообщение — команда /restart этому боту: текст (не подпись к файлу) с командой в начале, как её
 * помечает Telegram (bot_command с нуля), без имени или с именем этого бота.
 */
export function isRestartCommand(message, botUsername = "") {
  const m = COMMAND_RE.exec(typeof message?.text === "string" ? message.text : "");
  const first = message?.entities?.[0];
  if (!m || first?.type !== "bot_command" || first.offset !== 0) return false;
  return !m[1] || (Boolean(botUsername) && m[1].toLowerCase() === String(botUsername).toLowerCase());
}

/**
 * Что делать с /restart: ask — спросить владельца; group — отказ в группе; not-owner — отказ
 * человеку; drop — тишина (known: чат открыт этому боту — личка из списка доступа или группа
 * из списка; посторонним бот не отвечает ничем, как на любое их сообщение).
 */
export function restartVerdict({ chatType, chatId, senderId, ownerId, known = false }) {
  const owner = ID_RE.test(String(ownerId ?? "")) ? String(ownerId) : "";
  if (owner && chatType === "private" && String(senderId) === owner && String(chatId) === owner) return "ask";
  if (!known) return "drop";
  return chatType === "private" ? "not-owner" : "group";
}

const tokensEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
const validRecord = (v) => v !== null && typeof v === "object" && typeof v.token === "string" && ID_RE.test(String(v.chatId)) && Number.isSafeInteger(v.messageId);

/**
 * Команда одного бота. call(method, payload) — вызов Bot API, ответ — result; agent — { engine, id }
 * (по умолчанию из окружения лаунчера); ownerOf() — id владельца. Не агент реестра — null.
 */
export function createPanelRestart({
  stateDir, call, env = process.env, agent = { engine: env.AGENT_CONSOLE_ENGINE, id: env.AGENT_CONSOLE_AGENT_ID },
  ownerOf = () => restartOwnerOf(agent, env), t = restartTranslator(env), log = () => {}, now = Date.now,
  confirmMs = RESTART_CONFIRM_MS, resultMs = RESTART_RESULT_MS, stepMs = RESULT_STEP_MS,
}) {
  const target = restartTargetOf(agent);
  if (!target || !stateDir) return null;
  const file = join(stateDir, RESTART_FILE);
  const name = String(agent.id).trim();
  let expiryTimer = null;
  const groupRefused = new Map(); // чат группы → когда отказали

  const owner = () => {
    try { const id = String(ownerOf() ?? ""); return ID_RE.test(id) ? id : ""; } catch { return ""; } // не узнали — никого
  };
  const say = (key, params = {}) => serviceText(t(key, { name, ...params }), t);
  const quiet = (what) => (error) => log(`перезапуск: ${what}: ${error?.message ?? error}`);
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });

  function read() {
    try { return readJsonState(file, { valid: validRecord, onCorrupt: ({ aside }) => log(`перезапуск: запрос испорчен, отложен в ${aside}`) }); }
    catch (error) { quiet("запрос не читается")(error); return null; }
  }
  // Забрать запрос себе: из двух процессов (уходящего и нового) переименование удаётся одному.
  function take(token) {
    const taken = `${file}.${process.pid}-${randomBytes(4).toString("hex")}.taken`;
    try { renameSync(file, taken); } catch (error) {
      if (error?.code !== "ENOENT") quiet("запрос не забран")(error);
      return null;
    }
    try {
      const record = readJsonOptional(taken);
      if (validRecord(record) && tokensEqual(record.token, token)) return record;
      renameSync(taken, file); // успел смениться — чужой запрос на место
      return null;
    } catch (error) { quiet("запрос не прочитан")(error); return null; }
    finally { rmSync(taken, { force: true }); }
  }

  const edit = (record, text) => call("editMessageText", { chat_id: record.chatId, message_id: record.messageId, text });
  const report = (record, ok, reason = "") => call("sendMessage", {
    chat_id: record.chatId, text: ok ? say("restart.telegram.done") : say("restart.telegram.failed", { reason: reason || t("restart.telegram.no_answer") }),
    reply_parameters: { message_id: record.messageId, allow_sending_without_reply: true },
  }).catch(quiet("итог не отправлен"));

  function armExpiry(record) {
    clearTimeout(expiryTimer);
    expiryTimer = setTimeout(() => { void expire(record.token).catch(quiet("срок кнопок")); }, Math.max(0, record.expiresAt - now()) + 50);
    expiryTimer.unref?.();
  }
  async function expire(token) {
    const current = read();
    if (!current || !tokensEqual(current.token, token) || current.state !== "asked") return;
    if (now() < current.expiresAt) { armExpiry(current); return; }
    const record = take(token);
    if (record) await edit(record, say("restart.telegram.expired")).catch(quiet("срок не показан"));
  }

  // Ответ супервизора. reportOk — сообщать и об успехе: так делает новый процесс; уходящий
  // сообщает только отказ, а если его так и не сняли — что перезапуска не было.
  async function watch(record, { reportOk }) {
    const deadline = Number(record.queuedAt) + resultMs;
    let answered = null;
    for (;;) {
      answered = readCommandResult(env, record.commandId) ?? answered;
      if (answered && (reportOk || !answered.ok)) {
        const taken = take(record.token);
        if (taken) await report(taken, Boolean(answered.ok), String(answered.message ?? ""));
        return;
      }
      if (!(now() < deadline)) {
        const taken = take(record.token);
        if (taken) await report(taken, false, t(answered?.ok ? "restart.telegram.not_replaced" : "restart.telegram.no_answer"));
        return;
      }
      await sleep(stepMs);
    }
  }

  /** /restart: спросить владельца или отказать. known — чат открыт этому боту. */
  async function command(message, { known = false } = {}) {
    const chat = message?.chat ?? {};
    const verdict = restartVerdict({ chatType: chat.type, chatId: chat.id, senderId: message?.from?.id, ownerId: owner(), known });
    if (verdict === "drop") { log(`перезапуск: /restart из чата ${chat.id} — чат боту не открыт, без ответа`); return; }
    const reply = (text, extra = {}) => call("sendMessage", {
      chat_id: String(chat.id), text, reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true }, ...extra,
    });
    if (verdict !== "ask") {
      log(`перезапуск: /restart от ${message?.from?.id} (${verdict}) — отказ`);
      if (verdict === "group") {
        const at = groupRefused.get(String(chat.id));
        if (at !== undefined && now() - at < GROUP_REFUSAL_MS) return;
        for (const [id, when] of groupRefused) if (now() - when >= GROUP_REFUSAL_MS) groupRefused.delete(id);
        groupRefused.set(String(chat.id), now());
      }
      await reply(say("restart.telegram.owner_only"));
      return;
    }
    if (!readFleetStatus(env).running) { await reply(say("restart.telegram.failed", { reason: t("restart.telegram.service_down") })); return; }
    const previous = read();
    if (previous?.state === "queued" && now() - Number(previous.queuedAt) < resultMs) { await reply(say("restart.telegram.busy")); return; }
    // У нового запроса свой ключ: кнопки прежнего больше не действуют.
    if (previous) {
      const old = take(previous.token);
      if (old?.state === "asked") await edit(old, say("restart.telegram.expired")).catch(quiet("прежние кнопки не сняты"));
      else if (old) await report(old, false);
    }
    const token = randomBytes(12).toString("base64url");
    const sent = await reply(say("restart.telegram.ask", { minutes: Math.round(confirmMs / 60_000) }), {
      reply_markup: { inline_keyboard: [[
        { text: t("restart.telegram.yes"), callback_data: `${CALLBACK_PREFIX}:yes:${token}` },
        { text: t("restart.telegram.no"), callback_data: `${CALLBACK_PREFIX}:no:${token}` },
      ]] },
    });
    const messageId = Number(sent?.message_id);
    if (!Number.isSafeInteger(messageId)) { log("перезапуск: Telegram не вернул номер сообщения с кнопками — запроса нет"); return; }
    const record = { version: 1, token, chatId: String(chat.id), messageId, state: "asked", askedAt: now(), expiresAt: now() + confirmMs };
    writeFileAtomic(file, JSON.stringify(record));
    armExpiry(record);
  }

  /** Нажатие кнопки этого модуля (isCallback). */
  async function callback(query) {
    const answer = (text = "") => call("answerCallbackQuery", { callback_query_id: query.id, ...(text ? { text } : {}) }).catch(quiet("ответ на кнопку"));
    const m = CALLBACK_RE.exec(String(query?.data ?? ""));
    const msg = query?.message;
    const ownerId = owner();
    if (!m || !ownerId || String(query?.from?.id ?? "") !== ownerId || msg?.chat?.type !== "private" || String(msg.chat.id) !== ownerId) {
      log(`перезапуск: кнопка от ${query?.from?.id} в чате ${msg?.chat?.id} отклонена — не владелец или не его личка`);
      await answer(t("restart.telegram.owner_only_short"));
      return;
    }
    const [, choice, token] = m;
    const record = read();
    const current = record?.state === "asked" && tokensEqual(record.token, token) && record.chatId === String(msg.chat.id) && record.messageId === Number(msg.message_id);
    if (!current || !(now() < record.expiresAt)) {
      // Нажатие, которое Telegram отдал ещё раз новому процессу после перезапуска, — без слов.
      const redelivered = !record && Number(msg.date) * 1000 < now() - confirmMs;
      await answer(redelivered ? "" : t("restart.telegram.stale"));
      const taken = current ? take(token) : null;
      if (taken) await edit(taken, say("restart.telegram.expired")).catch(quiet("срок не показан"));
      // Старое сообщение с кнопками: снять их, чтобы не нажимали снова.
      else if (!current) await call("editMessageReplyMarkup", { chat_id: String(msg.chat.id), message_id: msg.message_id, reply_markup: { inline_keyboard: [] } }).catch(quiet("старые кнопки не сняты"));
      return;
    }
    clearTimeout(expiryTimer);
    if (choice === "no") {
      const taken = take(token);
      await answer();
      if (taken) await edit(taken, say("restart.telegram.cancelled")).catch(quiet("отмена не показана"));
      return;
    }
    if (!readFleetStatus(env).running) {
      const taken = take(token);
      await answer();
      if (taken) await edit(taken, say("restart.telegram.failed", { reason: t("restart.telegram.service_down") })).catch(quiet("отказ не показан"));
      return;
    }
    // Ответ на нажатие и «перезапускаю» — до команды: после неё процесс могут снять в любой миг.
    await answer();
    await edit(record, say("restart.telegram.queued")).catch(quiet("«перезапускаю» не показано"));
    let commandId = "";
    try { commandId = enqueueCommand(env, { action: "restart", target }); } catch (error) {
      log(`перезапуск: команда не отдана: ${error?.message ?? error}`);
      const taken = take(token);
      // Человеку — простыми словами; код и путь ошибки — в журнал.
      const reason = error?.key ? messageOf(error, t) : t("restart.telegram.not_queued");
      if (taken) await edit(taken, say("restart.telegram.failed", { reason })).catch(quiet("отказ не показан"));
      return;
    }
    // Сразу за командой — отметка «отдано»: итог прочитает новый процесс, если этот снимут.
    const queued = { ...record, state: "queued", queuedAt: now(), commandId };
    try { writeFileAtomic(file, JSON.stringify(queued)); } catch (error) { quiet("отметка не записана — итог не придёт")(error); }
    log(`перезапуск: владелец подтвердил, команда ${commandId} отдана супервизору`);
    void watch(queued, { reportOk: false }).catch(quiet("ответ супервизора"));
  }

  /** Новый процесс: дождаться итога запроса прежнего или срока его кнопок. */
  async function resume() {
    const record = read();
    if (!record) return;
    if (record.state === "asked") { if (now() < record.expiresAt) armExpiry(record); else await expire(record.token); return; }
    if (record.state === "queued" && typeof record.commandId === "string" && record.commandId) {
      // Прежний процесс могли снять до правки сообщения: кнопки убрать и здесь (повтор безвреден).
      await edit(record, say("restart.telegram.queued")).catch(quiet("кнопки не сняты (может быть, уже)"));
      await watch(record, { reportOk: true });
      return;
    }
    take(record.token); // вид неизвестен — убрать, чтобы не мешал следующему
  }

  /** Меню бота у владельца: свои команды приёмника и «Перезапустить» (область — его личка). */
  async function menu(names = []) {
    const ownerId = owner();
    if (!ownerId) return false;
    const commands = [...new Set([...names, RESTART_COMMAND])].map((command) => ({ command, description: t(`telegram.menu.${command}`) }));
    await call("setMyCommands", { commands, scope: { type: "chat", chat_id: ownerId } });
    return true;
  }

  return {
    command, callback, resume, menu,
    isCallback: (query) => String(query?.data ?? "").startsWith(`${CALLBACK_PREFIX}:`),
  };
}
