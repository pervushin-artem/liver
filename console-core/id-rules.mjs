// Правила id агентов и проектов (смысл — в ids.mjs).
//
// Правила id без словаря: их берёт и console-core/paths.mjs, который не тянет за собой
// переводы (i18n.mjs читает словари и страницу панели при загрузке).

const ID_RE =/^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Номер разговора (сессии) Claude или потока Codex — UUID в любом регистре. */
export const isSessionId = (value) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(String(value ?? ""));

export const ID_MAX_LENGTH = 64;
// Имена устройств Windows. Каталог channels\con Node создаёт, а PowerShell 5.1
// его не видит (Test-Path → False): лаунчер такого агента не поднялся бы.
export const RESERVED_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

/** Ошибка id ключом словаря — { key, params } — или null, если id годен. */
export function idIssue(value) {
  const id = String(value ?? "");
  if (!id) return { key: "registry.id.empty", params: {} };
  if (id.length > ID_MAX_LENGTH) return { key: "registry.id.too_long", params: { max: ID_MAX_LENGTH } };
  if (!ID_RE.test(id)) return { key: "registry.id.charset", params: {} };
  if (RESERVED_RE.test(id)) return { key: "registry.id.reserved", params: { id } };
  return null;
}

/**
 * Имя папки агента, которое не выводит путь за пределы своего корня, — для агентов, чей id —
 * имя уже существующей папки, а не id реестра (Codex старой схемы, секретарь): такие имена
 * старше правила id и бывают с заглавными и «_», поэтому правило id к ним не применяется.
 * Отказ: пусто, длиннее предела, разделители путей, «.» и «..», имя устройства Windows.
 */
export function folderNameIssue(value) {
  const name = String(value ?? "");
  if (!name) return { key: "registry.id.empty", params: {} };
  if (name.length > ID_MAX_LENGTH) return { key: "registry.id.too_long", params: { max: ID_MAX_LENGTH } };
  if (/[\\/:\0]/.test(name) || name === "." || name === "..") return { key: "registry.id.not_folder", params: {} };
  if (RESERVED_RE.test(name.toLowerCase().replace(/\..*$/, ""))) return { key: "registry.id.reserved", params: { id: name } };
  return null;
}
