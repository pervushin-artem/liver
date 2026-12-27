// Группы, где бот есть, но которых нет в списке доступа (docs/ЧАТЫ.md, «Группы, где бот есть,
// но не разрешены»).
//
// Бота добавили в группу, а владелец не знает её chat id: Telegram показывает его только
// ботам и сторонним программам. Каждый, кто слушает Telegram за агента, — плагин Telegram в
// общем режиме Claude (вставка «seen groups» в console-core/plugin-reply-patch.mjs), роутер
// чатов Claude и мост Codex — видит сообщение из группы без записи в groups, отбрасывает его,
// как всегда, и отмечает группу здесь: номер, название, когда видел. Карточка «Доступ из
// Telegram» в веб-панели показывает такие группы с кнопкой «Разрешить». Разрешение — то же
// добавление группы, что и вручную: под код 2FA (console-core/guard.mjs). Сама отметка ничего
// не разрешает, и сообщения группы агенту не попадают.
//
// Файл — <каталог состояния движка>/seen-groups.json (у Claude — каталог агента, у моста
// Codex — его state, как архив переписки chat-log): { version: 1, groups: [{ id, title,
// firstSeen, lastSeen }] }. В файле — последние SEEN_STORE групп за SEEN_MAX_AGE_MS, панель
// показывает SEEN_KEEP самых недавних. Запись — не чаще раза в SEEN_REFRESH_MS на группу: в
// шумной группе бот видит каждое сообщение, а диску это ни к чему. Предел держат и файл
// (lastSeen), и память процесса (lastWrite): группа, вытесненная из файла, иначе писалась бы
// на каждое своё сообщение. Любая ошибка здесь сообщение не задерживает: отметка — подсказка.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { engineOf } from "./engines.mjs";
import { writeFileAtomic } from "./fsutil.mjs";

export const SEEN_GROUPS_FILE = "seen-groups.json";
export const SEEN_KEEP = 20;
export const SEEN_STORE = 100;
export const SEEN_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
export const SEEN_REFRESH_MS = 10 * 60_000;
const TITLE_MAX = 120;
const GROUP_RE = /^-\d{1,20}$/;

/** Файл отметок в каталоге состояния dir (тот, что у слушающего Telegram). */
export const seenGroupsFile = (dir) => join(dir, SEEN_GROUPS_FILE);
/** Каталог отметок агента: каталог агента и runtimeSubdir движка — как у архива переписки. */
export const seenGroupsDirOf = (agentDir, engine) => join(agentDir, engineOf(engine).runtimeSubdir);

// Название группы — чужой текст: одной строкой, без управляющих знаков, с пределом.
const cleanTitle = (title) => String(title ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, TITLE_MAX);
const timeOf = (iso) => { const at = Date.parse(iso); return Number.isFinite(at) ? at : NaN; };

function readRaw(dir) {
  try {
    const parsed = JSON.parse(readFileSync(seenGroupsFile(dir), "utf8").replace(/^\uFEFF/, ""));
    return Array.isArray(parsed?.groups) ? parsed.groups : [];
  } catch { return []; }
}

/** Отметки: свежие и верные, сначала недавние. → [{ id, title, firstSeen, lastSeen }]. */
export function readSeenGroups(dir, { now = Date.now(), limit = SEEN_KEEP } = {}) {
  const seen = new Set();
  return readRaw(dir)
    .filter((g) => GROUP_RE.test(String(g?.id)) && now - timeOf(g.lastSeen) <= SEEN_MAX_AGE_MS)
    .map((g) => ({ id: String(g.id), title: cleanTitle(g.title), firstSeen: Number.isFinite(timeOf(g.firstSeen)) ? g.firstSeen : g.lastSeen, lastSeen: g.lastSeen }))
    .sort((a, b) => timeOf(b.lastSeen) - timeOf(a.lastSeen))
    .filter((g) => !seen.has(g.id) && seen.add(g.id))
    .slice(0, limit);
}

// Когда процесс последний раз писал отметку группы: «каталог\0группа» → время. Предел размера —
// чтобы бот в тысяче групп не копил память; сброс лишь разрешает одну лишнюю запись.
const lastWrite = new Map();
const LAST_WRITE_MAX = 1000;

/**
 * Отметить группу chatId с названием title. → true, если файл записан. Исключений нет: сбой —
 * в log, сообщение группы отбрасывается как обычно.
 */
export function noteSeenGroup(dir, { chatId, title = "" } = {}, { now = Date.now(), log = () => {} } = {}) {
  try {
    const id = String(chatId ?? "");
    if (!dir || !GROUP_RE.test(id)) return false;
    const memo = `${dir}\0${id}`;
    const name = cleanTitle(title);
    const wrote = lastWrite.get(memo);
    if (wrote && now - wrote.at >= 0 && now - wrote.at < SEEN_REFRESH_MS && (!name || name === wrote.title)) return false;
    const groups = readSeenGroups(dir, { now, limit: SEEN_STORE });
    const known = groups.find((g) => g.id === id);
    if (known && now - timeOf(known.lastSeen) < SEEN_REFRESH_MS && (!name || name === known.title)) return false;
    const at = new Date(now).toISOString();
    const entry = { id, title: name || known?.title || "", firstSeen: known?.firstSeen ?? at, lastSeen: at };
    const next = [entry, ...groups.filter((g) => g.id !== id)].slice(0, SEEN_STORE);
    writeFileAtomic(seenGroupsFile(dir), `${JSON.stringify({ version: 1, groups: next }, null, 2)}\n`);
    if (lastWrite.size >= LAST_WRITE_MAX) lastWrite.clear();
    lastWrite.set(memo, { at: now, title: entry.title });
    return true;
  } catch (error) {
    log(`отметка группы не записана: ${error?.message ?? error}`);
    return false;
  }
}

/** Отметки без групп, которые уже в списке доступа (groups — объект access.json или список номеров). */
export function unallowedSeenGroups(dir, groups, { now = Date.now() } = {}) {
  const allowed = new Set(Array.isArray(groups) ? groups.map(String) : Object.keys(groups ?? {}));
  return readSeenGroups(dir, { now }).filter((g) => !allowed.has(g.id));
}
