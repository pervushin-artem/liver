// Что ждёт решения оператора — НА ДИСКЕ, а не в памяти процесса.
//
// Почему отдельный файл, а не поле в классе. 05.09.2026 оператор ответил на
// черновик, предложенный в 20:41, и получил вместо отправки сводку состояния.
// Причина: службу перезапустили в 20:49, а весь список ждущих разговоров и
// связка «сообщение оператору -> разговор» жили в Map внутри процесса. После
// перезапуска номер, который оператор видит у себя в чате, не значил уже
// ничего, и команда честно не находила адресата — но выглядело это как «агент
// меня не понимает».
//
// Тот же корень утопил и связь с аккаунтом: business_connection_id приходил
// только вместе с входящим сообщением и хранился в памяти. После перезапуска
// одобренный черновик отправить было НЕЧЕМ — до тех пор, пока собеседник не
// напишет ещё раз. То есть «+» оператора не срабатывал бы даже при живом
// номере.
//
// Правило, из которого написан модуль: состояние, на которое оператор ссылается
// СПУСТЯ ВРЕМЯ, обязано пережить перезапуск. Всё остальное можно держать в
// памяти.

import { existsSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";

import { readJsonState } from "../console-core/fsutil.mjs";

// Связок «сообщение -> разговор» накапливается по одной на каждый черновик.
// Без потолка файл рос бы вечно; глубже последних пятисот оператор не
// отвечает — там уже проще назвать номер.
const MAX_LINKS = 500;

export class PendingStore {
  /** onCorrupt({ path, aside, error }) — испорченный файл отложен в сторону. */
  constructor(dir, { onCorrupt = () => {} } = {}) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    this.path = join(dir, "pending.json");
    this.onCorrupt = onCorrupt;
    this.data = this.load();
  }

  load() {
    const empty = { version: 1, connectionId: "", offers: {}, links: [] };
    // Битый файл не роняет службу и не затирается молча: он отложен рядом
    // (pending.json.corrupt-<время>), оператору сказано, начинаем с пустого.
    const raw = readJsonState(this.path, { onCorrupt: this.onCorrupt });
    if (!raw) return empty;
    return {
      version: 1,
      connectionId: String(raw.connectionId ?? ""),
      offers: raw.offers && typeof raw.offers === "object" ? raw.offers : {},
      links: Array.isArray(raw.links) ? raw.links : [],
    };
  }

  save() {
    // Через временный файл: обрыв на середине записи оставил бы файл
    // нечитаемым, то есть стёр бы разом все ждущие разговоры.
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), "utf8");
    renameSync(tmp, this.path);
  }

  /** Идентификатор связи с обслуживаемым аккаунтом. */
  get connectionId() {
    return this.data.connectionId;
  }

  setConnectionId(id) {
    const value = String(id ?? "");
    if (this.data.connectionId === value) return;
    this.data.connectionId = value;
    this.save();
  }

  /**
   * Завести ждущий разговор. На один разговор — не больше одного ожидания:
   * второй черновик по тому же чату означает, что первый устарел, и держать оба
   * значило бы дать оператору отправить снятый ответ.
   */
  setOffer(chatId, offer) {
    this.data.offers[String(chatId)] = {
      kind: String(offer.kind ?? "draft"),
      text: String(offer.text ?? ""),
      who: String(offer.who ?? ""),
      // Сообщение владельцу, в котором черновик показан целиком. 0 — не показан (отправка
      // не удалась или запись старой версии): такой отправлять нельзя.
      messageId: Number.isSafeInteger(offer.messageId) ? offer.messageId : 0,
      // Длинный черновик показан частями: первая из них (0 — одна часть или запись старой версии).
      firstMessageId: Number.isSafeInteger(offer.firstMessageId) ? offer.firstMessageId : 0,
      at: new Date().toISOString(),
    };
    this.save();
  }

  getOffer(chatId) {
    return this.data.offers[String(chatId)] ?? null;
  }

  dropOffer(chatId) {
    const key = String(chatId);
    if (!(key in this.data.offers)) return;
    delete this.data.offers[key];
    this.data.links = this.data.links.filter((link) => link.chatId !== key);
    this.save();
  }

  listOffers() {
    return Object.entries(this.data.offers).map(([chatId, offer]) => ({ chatId, ...offer }));
  }

  /** Связать сообщение, отправленное оператору, с разговором. */
  linkMessage(messageId, chatId) {
    const key = String(messageId);
    this.data.links = this.data.links.filter((link) => link.messageId !== key);
    this.data.links.push({ messageId: key, chatId: String(chatId) });
    if (this.data.links.length > MAX_LINKS) {
      this.data.links = this.data.links.slice(this.data.links.length - MAX_LINKS);
    }
    this.save();
  }

  chatIdByMessage(messageId) {
    const key = String(messageId);
    const found = this.data.links.find((link) => link.messageId === key);
    return found ? found.chatId : null;
  }
}
