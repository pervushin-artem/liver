// Пределы для памяти долгоживущих процессов (мосты, роутер, сервер панели, держатели консолей):
// словарь с наибольшим числом записей, уборка просроченного, предел очереди записи в поток.
// Одно место для правила «множества и очереди — с пределом и очисткой» (docs/ЭТАЛОН-КОДА.md,
// «Работа ленивая и ограниченная»).

/**
 * Записать key → value в map так, чтобы в нём было не больше limit записей: лишние уходят
 * с самых старых (Map помнит порядок вставки). Запись того же ключа переносит его в конец.
 */
export function setBounded(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value);
  return map;
}

/** Убрать из map записи, срок которых (expiresOf(значение), мс) уже прошёл к now. */
export function dropExpired(map, now, expiresOf = (value) => value) {
  for (const [key, value] of map) if (!(expiresOf(value) >= now)) map.delete(key);
  return map;
}

// Предел отставания читателя консоли — знаки, ждущие в очереди его потока сверх снимка: у
// держателя консоли (console-host/holder.mjs) и сервера панели (web-panel/terminals.mjs,
// terminals-tmux.mjs); у страницы — своя копия числа (AgentDash.CONSOLE_BACKLOG_LIMIT).
// Читающий зритель столько не отстаёт: ConPTY и tmux отдают в секунду заметно меньше, а
// канал на той же машине разгребается сразу. Не читающий отстаёт без конца — на нём предел
// и срабатывает.
export const STREAM_BACKLOG_LIMIT = 4 * 1024 * 1024;

/**
 * Поток отстал: в очереди записи потока (socket, ответ HTTP) больше limit знаков сверх
 * allowance — того, что поток законно держит разом (снимок экрана нового зрителя).
 * Медленного читателя такой поток не догонит: его отключают или пропускают ему кадры, а свежий
 * снимок возвращает ему экран целиком.
 */
export const streamLagging = (stream, limit, allowance = 0) => Number(stream?.writableLength ?? 0) > limit + allowance;
