// Агент-секретарь: отвечает в личной переписке ОТ ИМЕНИ оператора.
//
// Не сессия Claude Code в консоли, как остальные агенты флота, а служба: одна на
// всех собеседников. Пятьдесят разговоров — это пятьдесят папок с историей, а не
// пятьдесят программ; иначе память кончилась бы на десятом.
//
// Устройство цикла:
//   getUpdates -> business_message -> история -> отложенный ответ -> отправка.
//
// Три вещи, ради которых он написан именно так, а не проще:
//
//   1. Пауза в МИНУТАХ и молчание ночью. Мгновенный ответ в четыре утра выдаёт
//      машину вернее любой формулировки (см. schedule.mjs).
//   2. Подготовка ответа отменяема. Пришло новое сообщение — начатое
//      выбрасывается, отсчёт начинается заново. Собеседник, написавший
//      «спасибо, сам нашёл», не должен получить ответ на снятый вопрос.
//   3. Внутри разговора строго по очереди, между разговорами параллельно с
//      потолком. Два ответа одному человеку одновременно разъедутся по смыслу.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

import { APPROVED_ACCESS, readApproved } from "../console-core/approved-access.mjs";
import { FALLBACK, readLanguage, translator } from "../console-core/i18n.mjs";
import { createTelegramApi } from "../console-core/telegram-api.mjs";
import { TELEGRAM_TEXT_LIMIT, chunkText } from "../console-core/telegram-text.mjs";
import { ConversationStore, recentMessages } from "./store.mjs";
import { PendingStore } from "./pending.mjs";
import { OperatorDialogue, buildOperatorPrompt, parseOperatorDecision } from "./operator.mjs";
import { buildPrompt, readKnowledge, startGeneration } from "./compose.mjs";
import { ownerNames } from "./owner.mjs";
import { readIncoming } from "./incoming.mjs";
import { oneLine } from "./prompt-data.mjs";
import {
  DEFAULT_CONFIG, isGenerationStale, isTrustedConnection, servedAccountId, isWithinReplyWindow,
  nextWorkingMoment, parseOperatorCommand, parseSendApproval, plannedReplyAt, resolveOperatorTarget,
} from "./schedule.mjs";

/** Кто управляет и чей аккаунт — при 2FA из сверки лаунчера, а не из файла. */
export function loadConfig(stateDir, env = process.env) {
  const path = join(stateDir, "secretary.json");
  if (!existsSync(path)) throw new Error(`нет настроек: ${path}`);
  let raw = JSON.parse(readFileSync(path, "utf8"));
  if (!raw.token) throw new Error("в настройках нет token");
  if (env[APPROVED_ACCESS]) {
    const approved = readApproved(APPROVED_ACCESS, env);
    if (!approved) throw new Error("одобренные настройки доступа повреждены");
    raw = { ...raw, operatorChatId: "", businessOwnerUsername: "", businessOwnerId: "", ...approved };
  }
  return {
    token: String(raw.token),
    knowledgeDir: String(raw.knowledgeDir ?? ""),
    operatorChatId: raw.operatorChatId ? String(raw.operatorChatId) : "",
    // Чей аккаунт обслуживаем. Бота с включённым режимом секретаря может
    // подключить к СЕБЕ любой человек, узнавший его имя, — Telegram не
    // спрашивает у владельца бота разрешения. Без этой настройки чужой человек
    // заставил бы агента отвечать от своего имени нашей базой знаний, а
    // черновики его переписки улетали бы оператору.
    businessOwnerUsername: String(raw.businessOwnerUsername ?? ""),
    // Числовой id этого аккаунта; нужен, если он не совпадает с operatorChatId или имя
    // сменилось (schedule.mjs, isTrustedConnection).
    businessOwnerId: String(raw.businessOwnerId ?? ""),
    // Черновики по умолчанию ВКЛЮЧЕНЫ. Отпускать агента отвечать от чужого имени
    // без присмотра с первого дня — риск не в коде, а в разговоре с живым
    // клиентом; выключается одной строкой, когда оператор посмотрит на неделю
    // работы.
    draftMode: raw.draftMode !== false,
    maxParallel: Number(raw.maxParallel) || 6,
    model: String(raw.model ?? "claude-opus-5-5"),
    schedule: { ...DEFAULT_CONFIG, ...(raw.schedule ?? {}) },
    // От чьего имени пишем — из настроек, а не из кода (см. owner.mjs).
    owner: ownerNames(raw),
  };
}

// Клиент Bot API — общий (console-core/telegram-api.mjs), со сроками по умолчанию: зависшее
// соединение обрывается, а не держит секретаря. Длинный опрос getUpdates (50 с) клиент ждёт
// дольше его timeout.
async function callApi(token, method, payload) {
  return createTelegramApi(token).call(method, payload ?? {});
}

export class Secretary {
  constructor(stateDir, config, log = console.log, env = process.env) {
    this.stateDir = stateDir;
    this.config = config;
    this.log = log;
    this.env = env;
    // Испорченный файл состояния отложен рядом (<имя>.corrupt-<время>) — сказать об этом
    // один раз: в журнал и оператору. После переноса файла на месте нет, повтора не будет.
    const onCorrupt = (found) => this.reportCorrupt(found);
    this.store = new ConversationStore(stateDir, { onCorrupt });
    this.knowledge = readKnowledge(config.knowledgeDir);
    this.connections = new Map(); // chatId -> business_connection_id
    this.trustedConnections = new Set(); // подключения обслуживаемого аккаунта
    this.revisions = new Map(); // chatId -> сколько сообщений пришло: черновик мог устареть, пока его показывали
    this.rejectedConnections = new Set(); // чужие — чтобы не спрашивать о них снова
    // Разговоры, ждущие решения оператора, — НА ДИСКЕ (см. pending.mjs). Номер
    // разговора он видит в своём чате и ссылается на него спустя время; всё, на
    // что можно сослаться спустя время, обязано пережить перезапуск службы.
    this.pendingStore = new PendingStore(stateDir, { onCorrupt });
    // Разговор с самим оператором. Он говорит обычными словами и вправе
    // сослаться на сказанное минуту назад («нет, второму»), поэтому хвост
    // переписки с ним нужен так же, как история переписки с клиентом.
    this.dialogue = new OperatorDialogue(stateDir, {
      onCorrupt,
      onSaveError: (error) => this.log(translator("ru")("secretary.state.dialogue_not_saved", { error: String(error?.message ?? error) })),
    });
    this.firstParts = new Map(); // последняя часть длинного сообщения оператору -> первая
    this.timers = new Map();      // chatId -> отложенный ответ
    this.running = new Map();     // chatId -> идущая подготовка
    this.albums = new Map();      // chatId -> последний разобранный альбом (media_group_id)
    this.offset = 0;
    this.stopping = false;
  }

  /** Файл состояния был испорчен и отложен в сторону: строка журнала (по-русски) и оператору (на языке панели). */
  reportCorrupt({ path, aside }) {
    // Текст ошибки разбора не передаётся: в нём бывает кусок файла, то есть чужой переписки.
    const params = { file: basename(path), aside: basename(aside) };
    this.log(translator("ru")("secretary.state.corrupt", params));
    void this.sendToOperator(translator(readLanguage(this.env) ?? FALLBACK)("secretary.state.corrupt", params));
  }

  /**
   * Доверенное ли подключение — со спросом у Telegram, если не знаем.
   *
   * Раньше набор доверенных заполнялся ТОЛЬКО из обновления business_connection,
   * а оно приходит один раз, в момент подключения. После перезапуска службы
   * знание терялось: связь есть, а мост считает, что её нет, и молча ничего не
   * отправляет. Оператор это и увидел в сводке — «НЕТ СВЯЗИ» при живой связи.
   *
   * Поэтому неизвестное подключение не отвергается сразу, а проверяется запросом
   * getBusinessConnection: у Telegram спрашиваем, чьё оно, и решаем по владельцу.
   * Ответ запоминается в обе стороны — и «наше», и «чужое».
   */
  async ensureTrusted(connectionId) {
    if (this.trustedConnections.has(connectionId)) return true;
    if (this.rejectedConnections.has(connectionId)) return false;
    try {
      const conn = await callApi(this.config.token, "getBusinessConnection", {
        business_connection_id: connectionId,
      });
      if (isTrustedConnection(conn, this.config)) {
        this.trustedConnections.add(connectionId);
        this.pendingStore.setConnectionId(connectionId);
        this.log(`подключение подтверждено: @${conn.user?.username}`);
        return true;
      }
      this.rejectedConnections.add(connectionId);
      await this.tellOperator(this.foreignAccountText(conn));
      return false;
    } catch (error) {
      // Не знаем — не отвечаем. Считать неизвестное своим значило бы отвечать от
      // чужого имени при первой же ошибке сети.
      this.log(`не смог проверить подключение ${connectionId}: ${error.message}`);
      return false;
    }
  }

  /** Отказ подключению. Имя могло совпасть и у чужого, поэтому решает человек и по id. */
  foreignAccountText(conn) {
    return `К боту подключён аккаунт @${conn.user?.username ?? "без имени"} (id ${conn.user?.id ?? "неизвестен"}), и я не могу подтвердить, что он ваш, — игнорирую его. `
      + "Имя можно подделать, поэтому смотрю на id. Если бота подключали не вы, ничего не меняйте. "
      + "Если вы, убедитесь, что это id вашего аккаунта, и впишите его в secretary.json в поле businessOwnerId (при включённой 2FA изменение нужно одобрить).";
  }

  /**
   * Имя собеседника, если его ещё не знаем.
   *
   * Обычно имя приходит вместе с сообщением, но у разговоров, начатых до того
   * как мы стали его запоминать (и у поднятых восстановлением), в карточке
   * пусто — и оператор видит «чат 1234567890». Номер вместо имени заставляет
   * его открывать Telegram и сверять вручную, то есть делает список бесполезным
   * ровно там, где он нужен: когда разговоров несколько.
   *
   * Спрашиваем у Telegram. Отказ — обычное дело (человек мог удалить аккаунт
   * или заблокировать бота), и он не должен ничему мешать: остаётся номер чата.
   */
  async ensureTitle(chatId) {
    const known = this.store.read(chatId).title;
    if (known) return known;
    try {
      const info = await callApi(this.config.token, "getChat", { chat_id: chatId });
      const who = [info.first_name, info.last_name].filter(Boolean).join(" ")
        || (info.username ? "@" + info.username : "");
      if (who) {
        this.store.setTitle(chatId, who);
        return who;
      }
    } catch (error) {
      this.log(`имя для ${chatId} не получено: ${error.message}`);
    }
    return "";
  }

  /**
   * Сообщение оператору. Возвращает номер отправленного сообщения.
   *
   * Разделено на «запомнить» и «отправить» намеренно: запись в историю разговора
   * — часть смысла, а не побочное действие сети, и она обязана происходить на
   * всех путях. Слитые в один метод, они проверялись бы только вместе с сетью,
   * то есть не проверялись бы вовсе.
   */
  async tellOperator(text) {
    // Наши слова тоже попадают в историю разговора с оператором: без них модель
    // не поймёт «нет, второму» — она не будет знать, что было первым.
    this.dialogue.append("us", String(text).slice(0, 600));
    return this.sendToOperator(text);
  }

  /**
   * Длинное — частями (общее деление ядра, console-core/telegram-text.mjs). Номер — последней
   * части (в ней подсказка оператору), номер первой — firstPartOf. Не ушла хоть одна часть —
   * null: показанный не целиком черновик отправить нельзя.
   */
  async sendToOperator(text) {
    if (!this.config.operatorChatId) {
      this.log(`[оператору, но чат не задан] ${text}`);
      return null;
    }
    const parts = chunkText(String(text), TELEGRAM_TEXT_LIMIT, "newline");
    const ids = [];
    try {
      for (const part of parts) {
        const sent = await callApi(this.config.token, "sendMessage", { chat_id: this.config.operatorChatId, text: part });
        ids.push(sent?.message_id ?? null);
      }
    } catch (error) {
      this.log(`не смог написать оператору${ids.length ? ` (ушло частей: ${ids.length} из ${parts.length})` : ""}: ${error.message}`);
      return null;
    }
    const last = ids.at(-1);
    if (ids.length > 1 && last) {
      this.firstParts.set(last, ids[0]);
      if (this.firstParts.size > 50) this.firstParts.delete(this.firstParts.keys().next().value);
    }
    return last ?? null;
  }

  /** Номер первой части сообщения оператору с последней частью id (одна часть — он сам). */
  firstPartOf(id) {
    return this.firstParts.get(id) ?? id;
  }

  async handleBusinessMessage(update) {
    const message = update.business_message;
    if (!message?.chat?.id) return;
    const chatId = String(message.chat.id);
    const connectionId = String(message.business_connection_id ?? "");

    // Сообщение из непроверенного подключения не обрабатывается вовсе. Проверка
    // стоит ЗДЕСЬ, а не только при установке связи: обновления приходят одним
    // потоком, и порядок их прихода нам не подконтролен.
    if (!connectionId || !(await this.ensureTrusted(connectionId))) {
      this.log(`сообщение из непроверенного подключения ${connectionId || "(нет)"} — пропускаю`);
      return;
    }
    this.connections.set(chatId, connectionId);
    this.pendingStore.setConnectionId(connectionId);

    // Сообщения САМОГО оператора, отправленные руками, тоже приходят сюда.
    // Записываем их как наши: без этого в истории будут дыры ровно там, где он
    // вмешался, и агент продолжит разговор так, будто этих слов не было.
    // Подключение проверено выше, значит отправитель с id аккаунта — сам владелец.
    // Прежний код ждал полей, которых в Bot API нет, и принимал его слова за слова
    // собеседника (сверено с документацией, 30.11.2026).
    const sender = String(message.from?.id ?? "");
    const role = message.sender_business_bot || (sender && sender === servedAccountId(this.config)) ? "us" : "them";
    // Отправленное этим же ботом уже записано в send().
    if (message.sender_business_bot && String(message.sender_business_bot.id) === this.config.token.split(":")[0]) return;
    const incoming = readIncoming(message);
    if (!incoming) return; // служебное событие, не реплика
    const { text, answerable } = incoming;

    // Имя собеседника запоминаем при первом же его сообщении: оператору нужно
    // видеть, КТО пишет, а не только номер чата. Из своих сообщений имя не
    // берём — там он сам.
    if (role === "them") {
      const from = message.from ?? {};
      const who = [from.first_name, from.last_name].filter(Boolean).join(" ")
        || (from.username ? "@" + from.username : "");
      if (who) this.store.setTitle(chatId, who);
    }
    this.store.append(chatId, role, text, new Date((message.date ?? Date.now() / 1000) * 1000));
    this.revisions.set(chatId, (this.revisions.get(chatId) ?? 0) + 1);
    this.log(`[${chatId}] ${role === "them" ? "входящее" : "оператор ответил сам"}: ${text.slice(0, 60)}`);

    if (role === "us") {
      // Оператор ответил сам — ни отложенный ответ, ни черновик, ни поручение больше
      // не нужны: «+» отправил бы второй ответ на то же сообщение.
      this.cancelPending(chatId);
      this.store.setOperatorNote(chatId, "");
      this.pendingStore.dropOffer(chatId);
      return;
    }

    // Альбом приходит отдельными сообщениями, подпись — у одного из них. Фото без
    // подписи из уже разобранного альбома решения не меняет: ни второго уведомления,
    // ни передачи владельцу подписанного альбома. Срок ответа сдвигается.
    const album = message.media_group_id ? String(message.media_group_id) : "";
    const sameAlbum = album !== "" && this.albums.get(chatId) === album;
    this.albums.set(chatId, album);
    if (!answerable && sameAlbum) {
      this.replan(chatId);
      return;
    }

    if (!answerable) {
      // Содержания секретарь не видел, значит и отвечать на него не может — ни сейчас,
      // ни черновиком или по указанию, которые готовились до этого сообщения.
      this.cancelPending(chatId);
      this.store.setHandedToOperator(chatId, true);
      this.store.setOperatorNote(chatId, "");
      this.pendingStore.dropOffer(chatId);
      await this.offerToOperator(chatId, "escalation", `Пришло сообщение без текста — сам не отвечаю, посмотрите его в Telegram.\n\n${text}`);
      return;
    }

    // НОВОЕ входящее снимает отметку «передан оператору».
    //
    // Отметка нужна, чтобы агент не отвечал на тот самый вопрос, который уже
    // отдал человеку. Но она была замком навсегда: один раз позвав оператора,
    // агент замолкал в этом разговоре до конца времён. Оператор это и увидел
    // 04.09.2026 — написал «Тест», сообщение записалось, а ответа не было, и
    // выглядело это как «агент меня не видит».
    //
    // Новый вопрос заслуживает нового решения. Если он опять пограничный — агент
    // снова позовёт человека, и это честно: оператор увидит каждое сообщение,
    // требующее его. Молчание же не сообщает ничего.
    this.store.setHandedToOperator(chatId, false);
    // Указание оператора относилось к ПРОШЛОМУ сообщению. Собеседник написал
    // новое — «ответь ему покороче» к нему уже не относится, и тянуть его
    // дальше значило бы исполнять снятую команду.
    this.store.setOperatorNote(chatId, "");
    this.pendingStore.dropOffer(chatId);
    this.replan(chatId);
  }

  /** Остановка службы: запланированные ответы и подготовка отменяются, новые не начинаются. */
  shutdown() {
    this.stopping = true;
    for (const chatId of new Set([...this.timers.keys(), ...this.running.keys()])) this.cancelPending(chatId);
  }

  cancelPending(chatId) {
    const timer = this.timers.get(chatId);
    if (timer) { clearTimeout(timer); this.timers.delete(chatId); }
    const running = this.running.get(chatId);
    if (running) { running.cancel(); this.running.delete(chatId); }
  }

  /**
   * Переназначить ответ. Вызывается на каждое входящее — в этом и состоит
   * склейка очередей: пока человек пишет, отсчёт начинается заново, и ответ
   * уходит один на всё сказанное.
   */
  replan(chatId) {
    this.cancelPending(chatId);
    if (this.stopping) return; // после перезапуска разговор подберёт recover()
    const chat = this.store.read(chatId);
    if (chat.handedToOperator) return;

    const last = chat.messages[chat.messages.length - 1];
    const lastAt = last ? new Date(last.at) : new Date();
    const planned = plannedReplyAt(lastAt, this.config.schedule);
    if (!planned) return;

    // Срок мог уже пройти: служба перезапускалась, подготовка шла долго,
    // разговор подобран восстановлением. Отправлять «сразу» в этом случае
    // нельзя — момент считался от СТАРОГО сообщения и рабочих часов тогда, а
    // отвечать мы будем сейчас. Пересчитываем от текущего времени, иначе ответ
    // уйдёт в час ночи по расписанию вчерашнего дня.
    const now = new Date();
    const at = planned.getTime() >= now.getTime()
      ? planned
      : nextWorkingMoment(now, this.config.schedule);
    if (!at) return;

    // Окно Telegram: отвечать от имени человека можно только пока с последней
    // активности прошло меньше суток. Если запланированный срок за него выходит,
    // отправить будет НЕЛЬЗЯ, и узнали бы мы об этом отказом при отправке — то
    // есть когда собеседник уже сутки ждёт. Отдаём оператору сразу.
    if (!isWithinReplyWindow(lastAt, at, this.config.schedule)) {
      this.store.setHandedToOperator(chatId, true);
      const who = this.store.read(chatId).title || `чат ${chatId}`;
      this.tellOperator(`№${this.store.numberFor(chatId)} · ${who}: ответить успею только за пределами суточного окна Telegram — отвечайте руками, пока оно открыто.`);
      return;
    }

    const waitMs = Math.max(0, at.getTime() - Date.now());
    this.log(`[${chatId}] отвечу в ${at.toLocaleString("ru-RU")} (через ${Math.round(waitMs / 60000)} мин)`);
    this.timers.set(chatId, setTimeout(() => this.compose(chatId), waitMs));
  }

  async compose(chatId) {
    this.timers.delete(chatId);
    if (this.running.size >= this.config.maxParallel) {
      // Потолок нужен не ради памяти, а ради лимитов и стоимости. Отложить на
      // минуту дешевле, чем упереться в отказ и потерять ответ вовсе.
      this.timers.set(chatId, setTimeout(() => this.compose(chatId), 60_000));
      return;
    }

    const chat = this.store.read(chatId);
    const forSeq = chat.lastIncomingSeq;
    const prompt = buildPrompt(this.knowledge, chat, recentMessages(chat), chat.operatorNote, this.config.owner ?? ownerNames());
    const generation = startGeneration(prompt, { model: this.config.model });
    generation.forSeq = forSeq;
    this.running.set(chatId, generation);

    const result = await generation.done;
    this.running.delete(chatId);
    if (result.cancelled) return;

    // Пока готовили, могло прийти новое сообщение. Отправлять устаревший ответ
    // нельзя: это выглядит как глухой собеседник.
    const fresh = this.store.read(chatId);
    if (isGenerationStale(generation, fresh)) {
      this.log(`[${chatId}] ответ устарел — собеседник дописал, готовлю заново`);
      this.replan(chatId);
      return;
    }

    if (!result.ok) {
      await this.tellOperator(`Не смог подготовить ответ (чат ${chatId}): ${result.error}`);
      this.store.setHandedToOperator(chatId, true);
      return;
    }

    if (result.action === "operator") {
      this.store.setHandedToOperator(chatId, true);
      const tail = recentMessages(fresh, 4).map((m) => `${m.role === "them" ? "он" : "вы"}: ${m.text}`).join("\n");
      // Раньше такое сообщение не было привязано к разговору вовсе: оператор
      // отвечал на него «Ответь что-нибудь» и получал сводку состояния.
      await this.offerToOperator(chatId, "escalation", `Нужны вы.\nПричина: ${result.reason}\n\n${tail}`);
      return;
    }

    // Ответ по поручению владельца — всегда черновик, даже если черновики выключены:
    // о поручении сказала модель, а она читала переписку с посторонними.
    if (this.config.draftMode || chat.operatorNote) {
      // Черновик без способа его одобрить — половина работы: оператор видит
      // текст, но отправить не может. Привязываемся к номеру сообщения, чтобы
      // он отвечал прямо на него — так не нужно ни кодов, ни команд.
      const tail = recentMessages(fresh, 2).map((m) => `${m.role === "them" ? "он" : "вы"}: ${m.text}`).join("\n");
      await this.offerToOperator(chatId, "draft", `${tail}\n\n— — —\n${result.text}`, result.text);
      this.store.setOperatorNote(chatId, "");
      this.log(`[${chatId}] черновик отправлен оператору`);
      return;
    }

    this.store.setOperatorNote(chatId, "");
    await this.send(chatId, result.text);
  }

  /**
   * Через какую связь отправлять в этот разговор.
   *
   * Связь одна на весь обслуживаемый аккаунт, а не своя у каждого чата:
   * business_connection_id выдаётся аккаунту. Поэтому сохранённая с прошлого
   * раза годится для любого разговора — и это единственное, что позволяет
   * отправить одобренный черновик после перезапуска службы. Раньше здесь был
   * отказ «нет связи с аккаунтом» до тех пор, пока собеседник не напишет ещё
   * раз: то есть «+» оператора не срабатывал молча и по причине, которую он
   * никак не мог знать.
   */
  connectionFor(chatId) {
    return this.connections.get(String(chatId)) || this.pendingStore.connectionId || "";
  }

  async send(chatId, text) {
    const connectionId = this.connectionFor(chatId);
    if (!connectionId) {
      await this.tellOperator(`Нет связи с аккаунтом для чата ${chatId}, ответ не отправлен:\n\n${text}`);
      return false;
    }
    const parts = chunkText(String(text), TELEGRAM_TEXT_LIMIT, "newline");
    let delivered = 0;
    try {
      for (const part of parts) {
        await callApi(this.config.token, "sendMessage", { business_connection_id: connectionId, chat_id: chatId, text: part });
        delivered++;
      }
      this.store.append(chatId, "us", text);
      this.log(`[${chatId}] отправлено: ${text.slice(0, 60)}`);
      return true;
    } catch (error) {
      // Часть уже у собеседника: она — в истории, и оператор знает, сколько ушло, чтобы не повторить её.
      if (delivered) this.store.append(chatId, "us", parts.slice(0, delivered).join("\n"));
      const partial = delivered ? ` (ушло частей: ${delivered} из ${parts.length})` : "";
      await this.tellOperator(`Не удалось отправить ответ в чат ${chatId}${partial}: ${error.message}\n\n${text}`);
      return false;
    }
  }

  async poll() {
    const updates = await callApi(this.config.token, "getUpdates", {
      offset: this.offset,
      timeout: 50,
      // Обычные сообщения БОТУ не запрашиваются вовсе: командного канала у
      // агента нет, и посторонний, написавший боту напрямую, не должен даже
      // попадать в очередь обработки. Меньше поверхности — меньше и способов ею
      // воспользоваться.
      allowed_updates: ["business_connection", "business_message", "message"],
    });
    for (const update of updates) {
      this.offset = Math.max(this.offset, Number(update.update_id) + 1);
      try {
        await this.handleUpdate(update);
      }
      catch (error) {
        // Сбой на ОДНОМ сообщении не должен останавливать остальные: при полусотне
        // разговоров это означало бы, что одно кривое сообщение затыкает всех.
        // Само сообщение при этом уже записано в файл своего собеседника —
        // потеряться ему негде, обработку можно повторить.
        this.log(`сбой обработки обновления ${update.update_id}: ${error.message}`);
        await this.tellOperator(`Не смог обработать входящее (обновление ${update.update_id}): ${error.message}`);
      }
    }
  }

  async handleUpdate(update) {
    if (update.business_connection) {
      const conn = update.business_connection;
      if (!isTrustedConnection(conn, this.config)) {
        // Не молчим: чужое подключение — это либо ошибка настройки, либо попытка
        // воспользоваться нашим ботом, и оператор должен узнать.
        this.log(`ЧУЖОЕ подключение отклонено: @${conn.user?.username ?? "?"} (ждём @${this.config.businessOwnerUsername})`);
        await this.tellOperator(this.foreignAccountText(conn));
        return;
      }
      if (conn.is_enabled) {
        this.trustedConnections.add(String(conn.id));
        this.pendingStore.setConnectionId(String(conn.id));
      }
      else {
        this.trustedConnections.delete(String(conn.id));
        if (this.pendingStore.connectionId === String(conn.id)) this.pendingStore.setConnectionId("");
      }
      this.log(`связь с @${conn.user?.username} ${conn.is_enabled ? "установлена" : "снята"}: ${conn.id}`);
      return;
    }
    if (update.business_message) {
      await this.handleBusinessMessage(update);
      return;
    }

    // Обычное сообщение САМОМУ боту. Обрабатывается ровно одно — от оператора, и
    // только чтобы ответить состоянием. Раньше игнорировались все, включая его
    // собственные: бот молчал на «/start», выглядел мёртвым, и отличить «работает
    // и слушает» от «упал» было нечем.
    //
    // Командного канала это не создаёт: сравнение с номером чата из настроек
    // строгое, всё остальное отбрасывается молча и в обработку не попадает.
    if (update.message) {
      const chatId = String(update.message.chat?.id ?? "");
      if (!this.config.operatorChatId || chatId !== this.config.operatorChatId) return;
      await this.handleOperatorMessage(update.message);
    }
  }

  /**
   * Завести разговор, ждущий решения, и показать его оператору под НОМЕРОМ.
   *
   * Номер нужен по прямому требованию оператора: черновиков может прийти три от
   * трёх разных людей, и «ответь» не должно уйти не тому. Цитирование тоже
   * работает — номер для случаев, когда цитировать неудобно.
   */
  async offerToOperator(chatId, kind, body, draftText = "") {
    const number = this.store.numberFor(chatId);
    await this.ensureTitle(chatId);
    const who = this.store.read(chatId).title || `чат ${chatId}`;
    const hint = kind === "draft"
      ? `«${number} +» отправить · «${number} −» не отвечать · «${number} ваш текст» покажу новый черновик`
      : `«${number} ответь ему коротко» подготовлю по вашему указанию · «${number} ваш текст» покажу черновик · «${number} −» пропустить`;
    const { lastIncomingSeq } = this.store.read(chatId);
    const revision = this.revisions.get(chatId);
    const messageId = await this.tellOperator(`№${number} · ${who}\n\n${body}\n\n— — —\n${hint}`);
    // Пока показывали, собеседник написал новое или владелец ответил сам: черновик устарел.
    if (kind === "draft" && (this.store.read(chatId).lastIncomingSeq !== lastIncomingSeq || this.revisions.get(chatId) !== revision)) return number;
    const firstMessageId = messageId ? Number(this.firstPartOf(messageId)) : 0;
    this.pendingStore.setOffer(chatId, { kind, text: draftText, who, messageId: Number(messageId ?? 0), firstMessageId });
    if (messageId) this.pendingStore.linkMessage(messageId, chatId);
    if (firstMessageId && firstMessageId !== messageId) this.pendingStore.linkMessage(firstMessageId, chatId);
    return number;
  }

  /** Показать точный текст. Уйдёт он только после отдельной команды владельца. */
  async proposeText(chatId, text, reason = "Отправить этот текст?") {
    await this.offerToOperator(chatId, "draft", `${reason}\n\n${text}`, text);
  }

  /**
   * Единственный путь, которым текст уходит собеседнику по слову владельца. Условия
   * проверяет код, а не модель (30.11.2026: модель могла отправить от имени владельца
   * любой текст, минуя черновики, а запасной разбор — вопрос владельца):
   * - команда явная («+», «отправь») и не пересланная;
   * - разговор назван номером, цитатой или ждёт ровно один;
   * - отправляется ровно показанный черновик. Показ — РАНЬШЕ команды (номера сообщений в
   *   чате растут), цитата — именно на него. Иначе черновик показывается заново.
   */
  async approveDraft(message, number) {
    const quotedId = Number(message.reply_to_message?.message_id ?? 0);
    const quotedChat = quotedId ? this.pendingStore.chatIdByMessage(quotedId) : null;
    const drafts = this.pendingStore.listOffers().filter((offer) => offer.kind === "draft" && offer.text);
    let chatId = null;
    if (number !== null) chatId = this.store.chatIdByNumber(number);
    else if (quotedId) chatId = quotedChat;
    else if (drafts.length === 1) chatId = drafts[0].chatId;
    if (!chatId) {
      await this.tellOperator(`Не понял, какой черновик отправить. Назовите номер, например «2 +».\n\n${this.conversationList()}`);
      return;
    }
    const shownNumber = this.store.numberFor(chatId);
    const who = this.store.read(chatId).title || `чат ${chatId}`;
    const offer = this.pendingStore.getOffer(chatId);
    if (offer?.kind !== "draft" || !offer.text) {
      await this.tellOperator(`№${shownNumber} · ${who}: готового черновика нет, ничего не отправлено. «${shownNumber} ответь ему коротко» — подготовлю.`);
      return;
    }
    const seen = offer.messageId > 0 && Number.isSafeInteger(message.message_id) && message.message_id > offer.messageId
      && (!quotedId || (quotedId >= (offer.firstMessageId || offer.messageId) && quotedId <= offer.messageId));
    if (!seen) {
      await this.proposeText(chatId, offer.text, "Черновик обновился или не был показан, поэтому ничего не отправлено. Отправить этот текст?");
      return;
    }
    this.pendingStore.dropOffer(chatId);
    // О неудаче send() сообщает сам, вместе с текстом.
    if (await this.send(chatId, offer.text)) await this.tellOperator(`№${shownNumber} · ${who}: отправил показанный текст.`);
  }

  /**
   * Сообщение от оператора: решение по разговору либо просьба показать состояние.
   *
   * Адресация трёхступенчатая и НИКОГДА не догадывается: назван номер — берём
   * его; отвечено цитатой — берём тот разговор; ждёт ровно один — берём его.
   * Иначе честно просим номер и показываем список. Догадка здесь означала бы
   * чужой ответ живому человеку от имени оператора.
   */
  /**
   * Сообщение оператора: сначала пробуем ПОНЯТЬ, а не разобрать.
   *
   * Директива оператора 06.09.2026: «Я в чате с этим агентом не должен давать
   * кодовые команды, я пишу что-то агенту обсуждаем, он что-то предлагает, я с
   * ним советуюсь». Разбор по правилам работает до первой непредусмотренной
   * фразы — а живой человек так и пишет.
   *
   * Разбор остаётся ниже как запасной путь: модель может быть недоступна, и
   * канал управления не имеет права умереть вместе с ней. Короткие «+», «2 −»
   * работают в обоих путях — их у оператора не отнимают, но и не требуют.
   */
  async handleOperatorMessage(message) {
    // Пересланное и присланное через другого бота написал не владелец. Указанием это не
    // бывает ни для модели, ни для разбора правилами, и в её разговор с ним не попадает.
    if (message.forward_origin || message.external_reply || message.via_bot) {
      await this.tellOperator("Это чужой текст (переслан или ответ на сообщение из другого чата) — за указание его не принимаю. Напишите своими словами, что сделать.");
      return;
    }
    const text = String(message.text ?? "").trim();
    if (!text) return;

    const repliedId = String(message.reply_to_message?.message_id ?? "");
    const repliedChatId = repliedId ? this.pendingStore.chatIdByMessage(repliedId) : null;
    const repliedNumber = repliedChatId ? this.store.numberFor(repliedChatId) : null;

    this.dialogue.append("them", text);
    // Отправку разбирает код ДО модели: она в этом решении не участвует.
    const approval = parseSendApproval(text);
    if (approval) {
      await this.approveDraft(message, approval.number);
      return;
    }
    this.showTyping();

    // Отказ модели ловится ЗДЕСЬ, а не только внутри запуска: сломаться может и
    // сборка запроса, и сам вызов. Пойманный выше по течению, такой отказ
    // превращался бы в «не смог обработать входящее», и запасной разбор не
    // выполнялся бы никогда — то есть существовал бы только на бумаге.
    let decision = null;
    try {
      decision = await this.decideForOperator(text, repliedNumber);
    } catch (error) {
      decision = { ok: false, error: String(error?.message ?? error) };
    }
    if (decision?.ok) {
      await this.applyOperatorDecision(decision, text);
      return;
    }

    this.log(`решение по сообщению оператора не получено (${decision?.error ?? "модель недоступна"}) — разбираю правилами`);
    await this.handleOperatorCommand(message);
  }

  /** Показать «печатает»: оператор ждёт ответа модели несколько секунд. */
  showTyping() {
    if (!this.config.operatorChatId) return;
    callApi(this.config.token, "sendChatAction", {
      chat_id: this.config.operatorChatId, action: "typing",
    }).catch(() => {});
  }

  /** Что видит модель, решая за оператора. */
  operatorContext() {
    const offers = new Map(this.pendingStore.listOffers().map((o) => [o.chatId, o]));
    return this.store.listConversations().map((c) => {
      const chat = this.store.read(c.chatId);
      const offer = offers.get(c.chatId);
      return {
        number: c.number,
        who: c.title,
        handed: c.handedToOperator,
        pending: offer ? offer.kind : "",
        draft: offer && offer.kind === "draft" ? offer.text : "",
        tail: recentMessages(chat, 6)
          .map((m) => `  ${m.role === "them" ? "он" : "мы"}: ${oneLine(m.text)}`)
          .join("\n"),
      };
    });
  }

  /**
   * Спросить модель. Возвращает разобранное решение либо `{ok:false}`.
   *
   * Отдельным методом — чтобы его можно было подменить в проверках: настоящий
   * запуск `claude` в тестах означал бы, что путь исполнения не проверяется
   * вовсе.
   */
  async decideForOperator(text, repliedNumber) {
    const prompt = buildOperatorPrompt({
      conversations: this.operatorContext(),
      dialogue: this.dialogue.recent(),
      message: text,
      repliedNumber,
      draftMode: this.config.draftMode,
      owner: this.config.owner ?? ownerNames(),
    });
    try {
      // Срок короче, чем у подготовки ответа клиенту: там ждёт машина, здесь —
      // живой человек, который через минуту решит, что агент сломался.
      const generation = startGeneration(prompt, {
        model: this.config.model, timeoutMs: 90_000, parse: parseOperatorDecision,
      });
      return await generation.done;
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  }

  /**
   * Исполнить решение модели. Она может говорить, предложить текст, начать подготовку или
   * остановить ответ, но НЕ отправить: отправка — только approveDraft. ownerText — слова
   * самого владельца.
   */
  async applyOperatorDecision(decision, ownerText) {
    if (decision.action === "talk") {
      await this.tellOperator(decision.say);
      return;
    }

    const chatId = this.store.chatIdByNumber(decision.number);
    if (!chatId) {
      // Модель назвала разговор, которого нет. Молчать нельзя: команда
      // оператора не исполнена, и он об этом не узнает.
      await this.tellOperator(`Не нашёл разговор №${decision.number}.\n\n${this.conversationList()}`);
      return;
    }
    const who = this.store.read(chatId).title || `чат ${chatId}`;
    const number = decision.number;

    if (decision.action === "skip") {
      this.pendingStore.dropOffer(chatId);
      this.cancelPending(chatId);
      this.store.setHandedToOperator(chatId, true);
      await this.tellOperator(decision.say || `№${number} · ${who}: не отвечаю, дальше вы сами.`);
      return;
    }

    // «say» здесь не показывается: модель могла написать «отправил», хотя это черновик.
    if (decision.action === "reply") {
      await this.proposeText(chatId, decision.text);
      return;
    }

    if (decision.action === "instruct") {
      this.pendingStore.dropOffer(chatId);
      this.store.setHandedToOperator(chatId, false);
      // Слова владельца, а не пересказ модели: в пересказ могло попасть чужое указание.
      this.store.setOperatorNote(chatId, ownerText);
      await this.tellOperator(decision.say || `№${number} · ${who}: готовлю ответ.`);
      this.replan(chatId);
      return;
    }

    // action === "send": показать готовый черновик для подтверждения.
    const offer = this.pendingStore.getOffer(chatId);
    if (offer && offer.kind === "draft" && offer.text) {
      await this.proposeText(chatId, offer.text);
      return;
    }
    // Черновика нет — готовим. Слова владельца записываются, чтобы ответ тоже стал
    // черновиком, даже если черновики выключены.
    this.pendingStore.dropOffer(chatId);
    this.store.setHandedToOperator(chatId, false);
    this.store.setOperatorNote(chatId, ownerText);
    await this.tellOperator(`№${number} · ${who}: готового текста не было, готовлю ответ.`);
    this.replan(chatId);
  }

  /**
   * Запасной разбор по правилам — когда модель недоступна.
   *
   * Держится живым намеренно: канал управления, работающий только при живой
   * модели, отказывает ровно тогда, когда оператору нужнее всего вмешаться.
   */
  async handleOperatorCommand(message) {
    const command = parseOperatorCommand(String(message.text ?? ""));
    const repliedId = String(message.reply_to_message?.message_id ?? "");
    const repliedChatId = repliedId ? this.pendingStore.chatIdByMessage(repliedId) : null;
    const repliedNumber = repliedChatId ? this.store.numberFor(repliedChatId) : null;
    const pendingNumbers = this.pendingStore.listOffers().map((o) => this.store.numberFor(o.chatId));
    const knownNumbers = this.store.listConversations().map((c) => c.number);

    // Реплика без адресата и без команды — это «ты живой?», а не решение по
    // разговору. Отвечаем состоянием.
    if (command.action === "unclear" && command.number === null && repliedNumber === null) {
      await this.tellOperator(this.statusLine());
      return;
    }

    // Без модели вопрос владельца не отличить от текста собеседнику («Что там с этим
    // человеком?»). Текст без номера и цитаты не относится ни к кому.
    if (command.action === "reply" && command.number === null && repliedNumber === null) {
      await this.tellOperator(`Сейчас понимаю только команды с номером: «2 +», «2 −», «2 ответь ему коротко» или «2 ваш текст». Ничего не отправлено.\n\n${this.statusLine()}`);
      return;
    }

    const target = resolveOperatorTarget(command, repliedNumber, pendingNumbers, knownNumbers);
    if (!target.ok) {
      if (target.reason === "none") {
        await this.tellOperator(`Разговоров в памяти пока нет — командовать нечем.\n\n${this.statusLine()}`);
        return;
      }
      if (target.reason === "unknown") {
        await this.tellOperator(`Разговора №${command.number} у меня нет.\n\n${this.conversationList()}`);
        return;
      }
      await this.tellOperator(`Не понял, о ком речь. Назовите номер, например «${knownNumbers[0]} ответь».\n\n${this.conversationList()}`);
      return;
    }

    const chatId = this.store.chatIdByNumber(target.number);
    if (!chatId) {
      // Номер есть в списке, а разговора нет — рассогласование состояния.
      // Молчать здесь нельзя: команда оператора не исполнена.
      await this.tellOperator(`Не нашёл разговор №${target.number} — состояние разошлось.\n\n${this.conversationList()}`);
      return;
    }
    const offer = this.pendingStore.getOffer(chatId);
    const who = this.store.read(chatId).title || `чат ${chatId}`;

    if (command.action === "unclear") {
      await this.tellOperator(`№${target.number} · ${who}: не понял команду. «${target.number} +» отправить, «${target.number} −» не отвечать, «${target.number} ответь ему коротко» — подготовлю по указанию, либо просто напишите текст ответа.`);
      return;
    }

    if (command.action === "skip") {
      this.pendingStore.dropOffer(chatId);
      this.cancelPending(chatId);
      this.store.setHandedToOperator(chatId, true);
      await this.tellOperator(`№${target.number} · ${who}: не отвечаю, дальше вы сами.`);
      return;
    }

    if (command.action === "reply") {
      await this.proposeText(chatId, command.text);
      return;
    }

    if (command.action === "instruct") {
      // Указание, а не текст. Отправить его дословно означало бы написать
      // постороннему человеку «Ответь на тестовые сообщения что-нибудь» от
      // имени оператора — необратимо и позорно. Поэтому исполняем.
      this.pendingStore.dropOffer(chatId);
      this.store.setHandedToOperator(chatId, false);
      this.store.setOperatorNote(chatId, command.text);
      await this.tellOperator(`№${target.number} · ${who}: понял как указание — «${command.text}». Готовлю ответ и покажу вам.`);
      this.replan(chatId);
      return;
    }

    // action === "send" без явной команды («да», «ответь»): черновик — показать ещё раз.
    if (offer && offer.kind === "draft" && offer.text) {
      await this.proposeText(chatId, offer.text);
      return;
    }

    // Готового текста нет: либо это была просьба вмешаться, либо оператор сам
    // обратился к разговору по номеру. Он явно снимает границу — готовим ответ
    // заново, но по-прежнему показываем ему, а не отправляем молча.
    this.pendingStore.dropOffer(chatId);
    this.store.setHandedToOperator(chatId, false);
    await this.tellOperator(`№${target.number} · ${who}: готовлю ответ.`);
    this.replan(chatId);
  }

  pendingList() {
    const offers = this.pendingStore.listOffers();
    if (offers.length === 0) return "никто не ждёт.";
    return offers
      .map((offer) => `№${this.store.numberFor(offer.chatId)} — ${offer.who || offer.chatId}${offer.kind === "draft" ? " (черновик готов)" : " (нужны вы)"}`)
      .join("\n");
  }

  /**
   * Все разговоры с номерами.
   *
   * Показывается везде, где команда не понята: раньше в этом месте уходила
   * сводка состояния, одинаковая и на «нечего делать», и на «не понял вас», — и
   * оператор прочитал её как «не работает». Список даёт ему то, чем можно
   * командовать прямо сейчас.
   */
  conversationList() {
    const conversations = this.store.listConversations();
    if (conversations.length === 0) return "Разговоров в памяти нет.";
    const offers = new Map(this.pendingStore.listOffers().map((o) => [o.chatId, o]));
    const rows = conversations.map((c) => {
      const offer = offers.get(c.chatId);
      let mark = "";
      if (offer) mark = offer.kind === "draft" ? " — черновик готов" : " — нужны вы";
      else if (c.handedToOperator) mark = " — передан вам";
      else if (c.lastRole === "them") mark = " — готовлю ответ";
      return `№${c.number} · ${c.title}${mark}`;
    });
    return `Разговоры:\n${rows.join("\n")}\n\nКоманда: «${conversations[0].number} +» отправить · «${conversations[0].number} −» не отвечать · «${conversations[0].number} ответь ему коротко» — подготовлю по указанию.`;
  }

  /** Короткий ответ оператору: жив ли, в каком режиме, что сейчас делает. */
  statusLine() {
    const conversations = this.store.listChatIds().length;
    const waiting = this.timers.size;
    const preparing = this.running.size;
    // Честно: до первого сообщения связь мы просто НЕ ПРОВЕРЯЛИ. Писать «нет
    // связи» при живом подключении — пугать поломкой, которой нет.
    const linked = this.trustedConnections.size > 0
      ? `подключён к @${this.config.businessOwnerUsername}`
      : `связь проверю по первому сообщению на @${this.config.businessOwnerUsername}`;
    return [
      `Секретарь на связи, ${linked}.`,
      `Режим: ${this.config.draftMode ? "черновики (сам не отправляю)" : "ОТВЕЧАЮ САМ"}.`,
      `Разговоров в памяти: ${conversations}. Жду ответить: ${waiting}. Готовлю сейчас: ${preparing}.`,
      `Отвечаю с ${this.config.schedule.startHour}:00 до ${this.config.schedule.endHour}:00 по Москве.`,
      // Отладочную паузу видно в сводке намеренно: ответ через десять секунд
      // выдаёт машину, и забыть вернуть нормальную задержку очень легко.
      this.config.schedule.quietSeconds > 0
        ? `ОТЛАДКА: пауза ${this.config.schedule.quietSeconds} с вместо минут — верните перед боевой работой.`
        : `Пауза перед ответом: ${this.config.schedule.quietMinutes}-${this.config.schedule.quietMinutes + this.config.schedule.jitterMinutes} мин.`,
      // Отклонение от боевых часов выводится СРАВНЕНИЕМ с ними, а не написано
      // здесь числом: список отладочных послаблений, который держат в голове,
      // однажды остаётся включённым в бою — и ответ в четыре утра выдаёт машину.
      ...(this.config.schedule.startHour !== DEFAULT_CONFIG.startHour
        || this.config.schedule.endHour !== DEFAULT_CONFIG.endHour
        ? [`ОТЛАДКА: часы расширены вместо ${DEFAULT_CONFIG.startHour}:00–${DEFAULT_CONFIG.endHour}:00 — верните перед боевой работой.`]
        : []),
      `Черновиков ждут вашего решения: ${this.pendingStore.listOffers().length}.`,
      "",
      this.conversationList(),
    ].join(String.fromCharCode(10));
  }

  /**
   * Что делать при запуске службы с уже накопленным состоянием.
   *
   * Без этого перезапуск ТИХО хоронил всё незавершённое: отложенные ответы жили
   * в setTimeout внутри процесса, и после перезапуска никто не знал, что
   * человеку задолжали ответ. На живых данных 05.09.2026 так потерялись два
   * разговора — «Можно ответ?» и вопрос трёхдневной давности; оба лежали в
   * истории как непрочитанные, и никто ничего не заметил.
   *
   * Правило восстановления одно: последнее слово за собеседником, разговор не
   * передан оператору и по нему ничего не ждёт решения — значит мы должны
   * ответ.
   */
  async recover() {
    const saved = this.pendingStore.connectionId;
    if (saved && await this.ensureTrusted(saved)) {
      this.log(`связь с аккаунтом восстановлена из состояния: ${saved}`);
    }

    const now = Date.now();
    const windowMs = Math.max(1, this.config.schedule.replyWindowHours) * 3600_000;
    for (const chatId of this.store.listChatIds()) {
      // Имя спрашивается у ВСЕХ безымянных, а не только у тех, по кому сейчас
      // будет действие: список разговоров показывается оператору целиком, и
      // «чат 1234567890» в нём бесполезен ровно там, где список и нужен.
      await this.ensureTitle(chatId);
      const chat = this.store.read(chatId);
      const last = chat.messages[chat.messages.length - 1];
      if (!last || last.role !== "them") continue;
      if (chat.handedToOperator) continue;
      if (this.pendingStore.getOffer(chatId)) continue;

      const number = this.store.numberFor(chatId);
      const who = (await this.ensureTitle(chatId)) || `чат ${chatId}`;
      // Окно Telegram давно закрыто — отвечать нельзя ни нам, ни оператору.
      // Молчать об этом хуже всего: человек так и остался без ответа, и знать
      // об этом должен оператор, а не только журнал.
      if (now - new Date(last.at).getTime() > windowMs) {
        this.store.setHandedToOperator(chatId, true);
        await this.tellOperator(`№${number} · ${who}: остался без ответа с ${new Date(last.at).toLocaleString("ru-RU")}, окно Telegram закрыто — я отправить уже не смогу.\n\nОн писал: ${last.text}`);
        continue;
      }
      this.log(`[${chatId}] после перезапуска остался без ответа — планирую заново`);
      this.replan(chatId);
    }
  }

  async run() {
    this.log(`секретарь запущен, черновики ${this.config.draftMode ? "ВКЛ" : "выкл"}, модель ${this.config.model}`);
    try {
      await this.recover();
    } catch (error) {
      // Сбой восстановления не должен мешать работать с новыми сообщениями:
      // остановившийся секретарь хуже секретаря, забывшего один старый разговор.
      this.log(`восстановление не удалось: ${error.message}`);
    }
    for (;;) {
      try {
        await this.poll();
      } catch (error) {
        this.log(`опрос не удался: ${error.message}`);
        await new Promise((r) => setTimeout(r, 5_000));
      }
    }
  }
}

/**
 * Запустить службу в этом процессе: {secretary, running, stop}. running сам не завершается.
 * Номер пишет САМ потребитель токена, а не лаунчер. Лаунчер писал свой номер
 * (powershell), а панель ждала node.exe — и не узнавала живую службу: так
 * 31.10.2026 поднялся второй секретарь на тот же токен (panel\\agent-instance.ps1).
 */
export function startSecretary(stateDir) {
  const pidFile = join(stateDir, "bridge.pid");
  const secretary = new Secretary(stateDir, loadConfig(stateDir));
  writeFileSync(pidFile, String(process.pid), "ascii");
  return {
    secretary,
    running: secretary.run(),
    async stop() {
      secretary.shutdown();
      rmSync(pidFile, { force: true });
    },
  };
}

// Точка входа. Каталог состояния передаётся аргументом — тем же способом, каким
// панель запускает остальных агентов.
// Сравнение через pathToFileURL, а не склейкой строки: на Windows
// `import.meta.url` даёт три косые черты после file: и кодирует кириллицу в
// пути (например, «Документы»). Склеенная вручную строка не совпадала
// никогда, и служба молча выходила с кодом 0, ничего не написав, — самый
// неприятный вид поломки: выглядит как штатное завершение.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stateDir = process.argv[2];
  if (!stateDir) {
    console.error("нужен каталог состояния: node bridge.mjs <каталог>");
    process.exit(1);
  }
  // Мост может жить и вне репозитория (старый лаунчер Windows копирует его к себе),
  // а на Windows закрывать нечего — поэтому импорт по месту. Нет модуля — не стартуем.
  if (process.platform !== "win32") {
    const { securePrivateRoots } = await import("../console-core/private-dirs.mjs");
    securePrivateRoots(process.env, [stateDir]);
  }
  if (!existsSync(stateDir)) mkdirSync(stateDir, { recursive: true });
  startSecretary(stateDir);
}
