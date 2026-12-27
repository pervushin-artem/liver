// Правила id агентов и проектов (смысл — в ids.mjs).
//
// Правила id без словаря: их берёт и console-core/paths.mjs, который не тянет за собой
// переводы (i18n.mjs читает словари и страницу панели при загрузке).

const ID_RE =/^[a-z0-9]+(?:-[a-z0-9]+)*$/;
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
