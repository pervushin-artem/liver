// Вложение из Telegram — файлом в папку чата: один способ у роутера чатов (claude-router/) и
// моста Codex (codex-bridge/). Предел размера — у общего клиента (telegram-api.mjs, download):
// 20 МБ, больше Bot API ботам не отдаёт.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Байты вложения: { bytes, filePath, unique }; unique — file_unique_id из знаков, годных для имени. */
export async function fetchTelegramFile(tg, fileId) {
  const file = await tg.call("getFile", { file_id: fileId });
  if (!file?.file_path) throw new Error("Telegram не вернул file_path — файл мог устареть");
  return {
    bytes: await tg.download(file.file_path), filePath: file.file_path,
    unique: String(file.file_unique_id ?? "").replace(/[^a-zA-Z0-9_-]/g, "") || "file",
  };
}

/**
 * Скачать вложение новым файлом в dir; возвращает путь. Имя — время, номер файла и suffix
 * («.jpg», «-отчёт.pdf»; нет — расширение из Telegram). Два вложения одной миллисекунды и один файл,
 * скачанный дважды, ложатся рядом: имя занято — следующий номер, чужой файл не затирается.
 */
export async function saveTelegramFile(tg, fileId, dir, { suffix, now = Date.now } = {}) {
  const { bytes, filePath, unique } = await fetchTelegramFile(tg, fileId);
  const ext = (filePath.includes(".") ? filePath.split(".").pop() : "").replace(/[^a-zA-Z0-9]/g, "") || "bin";
  const base = `${now()}-${unique}`;
  await mkdir(dir, { recursive: true });
  for (let n = 1; ; n++) {
    const path = join(dir, `${base}${n > 1 ? `-${n}` : ""}${suffix ?? `.${ext}`}`);
    try {
      await writeFile(path, bytes, { flag: "wx" });
      return path;
    } catch (error) {
      if (error.code === "EEXIST") continue;
      await rm(path, { force: true }).catch(() => {}); // недописанный файл не остаётся; причина — в исключении
      throw error;
    }
  }
}
