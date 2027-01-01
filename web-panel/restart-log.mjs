// Журналы веб-панели restart.log и server.log. Отдельно от restart.mjs: тот запускается программой
// и ждёт на верхнем уровне, пока загрузятся модули панели, — модуль панели, который взял бы журнал
// из него, ждал бы его в ответ, и перезапуск не начался бы.

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

// Журнал больше этого — прежний уходит в «<имя>.1».
const LOG_LIMIT = 256 * 1024;

/**
 * Журнал шагов: строка на шаг, время и pid. Не пишется — не мешает перезапуску.
 * Больше LOG_LIMIT — уходит в `.1`: при открытии и перед каждой записью, так что журнал
 * долго работающего сервера (server.log) тоже не растёт без предела. `repeatMs` — та же
 * строка (шаг и текст) в пределах окна не пишется снова: обработчик, который падает на
 * каждом опросе страницы, иначе заполнил бы журнал одной ошибкой.
 */
export function openRestartLog(file, { repeatMs = 0, now = Date.now } = {}) {
  const rotate = () => {
    if (statSync(file, { throwIfNoEntry: false })?.size > LOG_LIMIT) renameSync(file, `${file}.1`);
  };
  try {
    mkdirSync(dirname(file), { recursive: true });
    rotate();
  } catch { /* без журнала, но перезапуск идёт */ }
  const lastWritten = new Map(); // «шаг\0текст» -> время записи
  return (step, text = "") => {
    if (repeatMs > 0) {
      const at = now();
      const key = `${step}\0${text}`;
      if (at - (lastWritten.get(key) ?? -Infinity) < repeatMs) return;
      if (lastWritten.size >= 100) for (const [k, t] of lastWritten) if (at - t >= repeatMs) lastWritten.delete(k);
      if (lastWritten.size >= 100) lastWritten.clear();
      lastWritten.set(key, at);
    }
    try { rotate(); } catch { /* занят — пишем в прежний */ }
    try { appendFileSync(file, `${new Date().toISOString()} [${process.pid}] ${step}${text ? `: ${text}` : ""}\n`, { mode: 0o600 }); } catch { /* диск */ }
  };
}
