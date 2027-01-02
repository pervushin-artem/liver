// Отложенная загрузка модулей панели в долгоживущем процессе: роутер чатов, мост Codex, команды
// Telegram, слушатель таймеров.
//
// Обновление панели агентов не перезапускает: статически загруженные модули остаются в памяти
// прежними, а import() берёт файл с диска — уже новый. Новому модулю может не хватить имени в
// прежнем, а прежний может ждать файл, которого больше нет. Вылечит это только перезапуск агента,
// поэтому отказ узнаётся здесь и называется прямо. Сам агента никто не перезапускает.
//
// Без своих импортов: модуль держит в памяти и слушатель таймеров, который словарей не грузит.

/** Код на диске новее загруженного. message — фраза человеку, cause — что сказал движок. */
export class StaleCodeError extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = "StaleCodeError";
  }
}

// Node и Bun (в нём работает Telegram-плагин) говорят об одном и том же по-разному. Нет пакета
// («Cannot find package») — не смесь версий, а неполная установка.
const NO_EXPORT = /does not provide an export named|^Export named .+ not found in module/;
const isMixedCode = (error) => NO_EXPORT.test(String(error?.message ?? ""))
  || (error?.code === "ERR_MODULE_NOT_FOUND" && /^Cannot find module/.test(String(error.message)));

/**
 * Модуль панели по первой надобности: lazyImport(() => import("./x.mjs"), { t, log }). t —
 * переводчик языка панели, нет его — фраза по-русски (для журнала). Смесь версий — строка в log и
 * StaleCodeError; любой другой отказ — как есть.
 */
export async function lazyImport(load, { t = null, log = console.error } = {}) {
  try { return await load(); } catch (error) {
    if (!isMixedCode(error)) throw error;
    log(`код панели обновлён, процесс работает на прежнем — нужен перезапуск агента: ${error.message}`);
    throw new StaleCodeError(t ? t("code.updated") : "Код обновлён, агенту нужен перезапуск", error);
  }
}
