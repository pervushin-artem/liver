// Секретарь и оператор (bridge.mjs): что ждёт решения оператора и под каким номером,
// одобрение черновика, сообщения и команды оператора, решение модели за него, списки и
// строка состояния. Половина класса Secretary: он наследует её, состояние (this.store,
// this.config, this.pendingStore…) и отправка в Telegram — у него.

import { recentMessages } from "./store.mjs";
import { buildOperatorPrompt, parseOperatorDecision } from "./operator.mjs";
import { startGeneration } from "./compose.mjs";
import { ownerNames } from "./owner.mjs";
import { oneLine } from "./prompt-data.mjs";
import { DEFAULT_CONFIG, parseOperatorCommand, parseSendApproval, resolveOperatorTarget } from "./schedule.mjs";

export class SecretaryOperatorSide {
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
}
