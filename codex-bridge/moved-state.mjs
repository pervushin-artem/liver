// Каталог агента переехал (install/move-to-projects.mjs), а полный путь к нему записан в
// инструкциях потока Codex. Сама роль не менялась, поэтому разговор продолжается, а не
// начинается заново: отпечаток сверяется и с инструкциями, какими они были на прежнем месте.
// Поток хранит старый текст, и новый путь агент узнаёт из первого сообщения после запуска.

/** Те же инструкции, какими они были, когда каталог состояния лежал в from. */
export function instructionsAt(text, stateDir, from) {
  return text.replaceAll(stateDir, () => from).replaceAll(stateDir.replaceAll("\\", "/"), () => from.replaceAll("\\", "/"));
}

/** Прежнее место, для которого сохранённый отпечаток верен; null — инструкции другие. */
export function movedInstructions({ saved, movedFrom, text, stateDir, fingerprint }) {
  if (!saved) return null;
  return (movedFrom ?? []).find((from) => fingerprint(instructionsAt(text, stateDir, from)) === saved) ?? null;
}

export function movedNote(from, stateDir) {
  return `[Служебное от моста] Твоя служебная папка переехала: вместо ${from} теперь ${stateDir}. В инструкциях этого разговора записан прежний путь — бери новый: файлы для отправки клади в его outbox.`;
}
