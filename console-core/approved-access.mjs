// Сверенный список доступа — процессу агента, минуя файл.
//
// Сверка при запуске (guard.mjs) проверяет файл. Читай плагин, роутер, мост Codex и секретарь
// его с диска ещё раз — правка между сверкой и чтением действовала бы, а плагин Claude при
// отдельном перезапуске брал бы вообще непроверенный список. Поэтому лаунчер передаёт то, что
// сверил, через окружение: файл
// после сверки ничего не решает, а окружение родителя агент поменять не может.
//
// Имена начинаются с TELEGRAM_: роутер, мост Codex и секретарь убирают такие переменные у
// сессий и команд. Ставятся в обе стороны: без 2FA чужое унаследованное значение снимается.

export const APPROVED_ACCESS = "TELEGRAM_APPROVED_ACCESS";
export const APPROVED_CHATS = "TELEGRAM_APPROVED_CHATS";

/** Поставить или снять по решению сверки. Сверено, но списка нет — отказ, а не чтение файла. */
export function setApproved(name, decision, env = process.env) {
  if (decision?.enforced !== true) {
    delete env[name];
    return;
  }
  if (!decision.snapshot) throw new Error("доступ: сверка не вернула одобренный список");
  env[name] = decision.snapshot;
}

/** Сверенный список: объект, а если его нет или он повреждён — null. */
export function readApproved(name, env = process.env) {
  try {
    const value = JSON.parse(env[name] ?? "");
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}
