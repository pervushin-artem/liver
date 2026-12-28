// История переписки по каждому собеседнику.
//
// Telegram НЕ отдаёт боту прошлую переписку: приходят только новые сообщения с
// момента подключения, метода «дай историю» в Bot API нет вовсе. Значит контекст
// разговора существует ровно в том объёме, который мы сохранили сами.
//
// Отсюда два следствия, определяющих устройство:
//   1. Пишем КАЖДОЕ сообщение — и входящее, и свой ответ. Пропущенное сюда
//      сообщение потеряно навсегда, восстановить его неоткуда.
//   2. Пишем и то, что оператор ответил руками. Иначе в истории будут дыры
//      ровно в тех местах, где он вмешался, и агент продолжит разговор так,
//      будто этих слов не было.

import { existsSync, mkdirSync, writeFileSync, renameSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { readJsonState } from "../console-core/fsutil.mjs";

export class ConversationStore {
  /** onCorrupt({ path, aside, error }) — испорченная история отложена в сторону (один раз на файл). */
  constructor(dir, { onCorrupt = () => {} } = {}) {
    this.dir = join(dir, "conversations");
    this.onCorrupt = onCorrupt;
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true });
  }

  file(chatId) {
    return join(this.dir, `${String(chatId).replace(/[^0-9-]/g, "")}.json`);
  }

  read(chatId) {
    const path = this.file(chatId);
    const blank = {
      chatId: String(chatId), title: "", number: 0, messages: [],
      lastIncomingSeq: 0, handedToOperator: false, operatorNote: "",
    };
    // Битый файл истории не роняет весь мост и не затирается молча: он отложен рядом
    // (<чат>.json.corrupt-<время>), об этом сказано один раз, разговор идёт с чистого листа.
    // Сбой чтения (файл занят) — исключение: пустая история, записанная поверх, стёрла бы его.
    const data = readJsonState(path, { onCorrupt: this.onCorrupt });
    if (!data) return blank;
    return {
      chatId: String(chatId),
      title: String(data.title ?? ""),
      number: Number(data.number) || 0,
      messages: Array.isArray(data.messages) ? data.messages : [],
      lastIncomingSeq: Number(data.lastIncomingSeq) || 0,
      handedToOperator: Boolean(data.handedToOperator),
      operatorNote: String(data.operatorNote ?? ""),
    };
  }

  /**
   * Постоянный номер разговора.
   *
   * Номер принадлежит РАЗГОВОРУ, а не отдельному черновику, и живёт на диске.
   * Раньше он выдавался на каждое сообщение оператору и хранился в памяти:
   * после перезапуска службы номер, который оператор видит у себя в чате,
   * переставал что-либо значить, а команда «2 +» уходила в никуда. И обратиться
   * к разговору, по которому черновика сейчас нет, было нечем вовсе — хотя
   * именно этого оператор и хотел: «три разных чата с тремя людьми».
   *
   * Номера не переиспользуются: следующий равен максимальному плюс один, даже
   * если промежуточные разговоры удалены. Повторно выданный номер означал бы,
   * что старая команда оператора попадает в чужую переписку.
   */
  numberFor(chatId) {
    const chat = this.read(chatId);
    if (chat.number > 0) return chat.number;
    let max = 0;
    for (const id of this.listChatIds()) {
      const other = Number(this.read(id).number) || 0;
      if (other > max) max = other;
    }
    chat.number = max + 1;
    this.write(chat);
    return chat.number;
  }

  chatIdByNumber(number) {
    const wanted = Number(number);
    if (!wanted) return null;
    for (const id of this.listChatIds()) {
      if ((Number(this.read(id).number) || 0) === wanted) return id;
    }
    return null;
  }

  /** Все разговоры с номерами — то, чем оператор может командовать. */
  listConversations() {
    return this.listChatIds()
      .map((id) => {
        const chat = this.read(id);
        const last = chat.messages[chat.messages.length - 1] ?? null;
        return {
          chatId: id,
          number: this.numberFor(id),
          title: chat.title || `чат ${id}`,
          handedToOperator: chat.handedToOperator,
          lastRole: last ? last.role : "",
          lastAt: last ? last.at : "",
        };
      })
      .sort((a, b) => a.number - b.number);
  }

  /**
   * Указание оператора, с которым готовить ответ («ответь ему покороче»).
   *
   * Лежит рядом с историей, а не в памяти: между «понял, готовлю» и готовым
   * черновиком проходят минуты, и перезапуск в этом промежутке превратил бы
   * указание в обычный ответ по базе знаний — молча, без следа.
   */
  setOperatorNote(chatId, note) {
    const chat = this.read(chatId);
    const value = String(note ?? "");
    if (chat.operatorNote === value) return chat;
    chat.operatorNote = value;
    this.write(chat);
    return chat;
  }

  /** Как зовут собеседника. Оператору нужно видеть, КТО пишет, а не номер чата. */
  setTitle(chatId, title) {
    const chat = this.read(chatId);
    if (!title || chat.title === title) return chat;
    chat.title = String(title);
    this.write(chat);
    return chat;
  }

  write(chat) {
    const path = this.file(chat.chatId);
    // Через временный файл: обрыв на середине записи оставил бы историю
    // нечитаемой, то есть стёр бы контекст разговора целиком.
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(chat, null, 2), "utf8");
    renameSync(tmp, path);
  }

  /**
   * Дописать сообщение. `role`: "them" — собеседник, "us" — наш ответ (в том
   * числе отправленный оператором руками).
   *
   * Номер входящего (`lastIncomingSeq`) — то, по чему определяется устаревшая
   * подготовка ответа: пока он не изменился, готовящийся ответ актуален.
   */
  append(chatId, role, text, at = new Date()) {
    const chat = this.read(chatId);
    chat.messages.push({ role, text: String(text ?? ""), at: at.toISOString() });
    if (role === "them") chat.lastIncomingSeq = chat.lastIncomingSeq + 1;
    this.write(chat);
    return chat;
  }

  setHandedToOperator(chatId, handed) {
    const chat = this.read(chatId);
    chat.handedToOperator = Boolean(handed);
    this.write(chat);
    return chat;
  }

  listChatIds() {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((name) => name.endsWith(".json") && !name.endsWith(".tmp"))
      .map((name) => name.replace(/\.json$/, ""));
  }
}

/**
 * Последние сообщения для запроса к модели.
 *
 * Всю переписку слать незачем и вредно: длинный разговор вытеснит из внимания
 * инструкции о том, КАК отвечать, а платить за него придётся на каждом
 * сообщении. Берём хвост.
 */
export function recentMessages(chat, limit = 40) {
  const all = Array.isArray(chat.messages) ? chat.messages : [];
  return all.slice(Math.max(0, all.length - limit));
}
