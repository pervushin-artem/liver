// Мелкие помощники моста Codex без состояния: текст ошибки, пауза, запись поверх занятого файла, ввод для Codex.
import { rename } from "node:fs/promises";

export function safeErrorForTelegram(error) {
  return formatError(error).replace(/\b\d{8,12}:[A-Za-z0-9_-]{20,}\b/g, "[token hidden]").slice(0, 500);
}

export function formatError(error) {
  return error instanceof Error ? error.message : String(error);
}

export function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

// На Windows переименование поверх файла, который кто-то держит открытым на
// чтение, отказывает EPERM/EBUSY. state.json читает панель;
// при читателе раз в 25 мс отказывает каждая третья попытка (замер). Отказ
// сохранения сразу после turn/start терял бы ответ уже идущего хода,
// поэтому — повтор с паузой, как в хранилище квитанций.
export async function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (attempt >= 20 || !["EPERM", "EBUSY", "EACCES"].includes(error?.code)) throw error;
      await delay(25 * (attempt + 1));
    }
  }
}

/** Строка TOML для `-c ключ=значение` Codex: экранирование (\\ \" \n \uXXXX) — как у JSON, кириллица допустима как есть (проверено исполнением). */
export const tomlString = (value) => JSON.stringify(String(value));

export function textInput(text) {
  return { type: "text", text, text_elements: [] };
}

export function sanitizeFileName(name) {
  return name.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(-100) || "document.bin";
}
