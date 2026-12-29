// Номера версий панели (решение владельца 27.12.2026): «x.yyyy», каждое мелкое обновление —
// +0.0001, чтобы не дойти до 1.9 за месяц. Показывается «1.3001» — всегда четыре цифры
// после точки. Под капотом метки и файл VERSION остаются трёхчастными: v1.3001.0 / 1.3001.0 —
// уже поставленные панели 1.3.0 обновляются прежним кодом, а он принимает только vX.Y.Z
// (для него 1.3001.0 > 1.3.0 — «вышла версия» с кнопкой; для перехода это годится).
//
// Значение версии внутри старшего номера:
// - прежние метки (Y < 1000): Y·1000 + Z — 1.3.0 → 1.3000, 1.2.1 → 1.2001;
// - новые (Y ≥ 1000, Z = 0): само Y — 1.3001.0 → 1.3001.
// Сравнение — по (X, значение); у новых меток Z — только запасной признак.
// Значение меньше 1000 записывается прежним видом X.0.Z (2.0.0, 2.0.1 → «2.0000», «2.0001»),
// иначе прочиталось бы как старая метка: так запись одна для любого значения.
//
// Без зависимостей: этот же файл берут программа Liver (desktop/main.mjs) и инструменты.
// Та же формула показа есть в web-panel/public/dash.js (formatVersion) — сверяет тест.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Метка выпуска панели: vX.Y.Z (служебные runtime-* — не выпуски). */
export const SEMVER_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;
/** С этого Y метка — нового вида (x.yyyy). */
export const NEW_STYLE_MINOR = 1000;

/** {major, minor, patch, value, newStyle}; недостающие части — 0. */
export function parseVersion(version) {
  const [major = 0, minor = 0, patch = 0] = String(version ?? "").trim().replace(/^v/, "").split(".").map((p) => Number(p) || 0);
  const newStyle = minor >= NEW_STYLE_MINOR;
  return { major, minor, patch, newStyle, value: newStyle ? minor : minor * 1000 + patch };
}

/** −1, 0, 1: по старшему номеру, потом по значению (у новых меток — потом по Z). */
export function compareVersions(a, b) {
  const pa = parseVersion(a), pb = parseVersion(b);
  const keys = (p) => [p.major, p.value, p.newStyle ? p.patch : 0];
  const ka = keys(pa), kb = keys(pb);
  for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return Math.sign(ka[i] - kb[i]);
  return 0;
}

/** Как версию видит человек: "1.3001.0" → "1.3001", "1.3.0" → "1.3000". */
export function formatVersion(version) {
  if (version == null || version === "") return "";
  const { major, value } = parseVersion(version);
  return `${major}.${String(value).padStart(4, "0")}`;
}

/** Запись значения меткой: 3001 → "1.3001.0", 1 → "2.0.1" (меньше 1000 — прежним видом). */
export function encodeVersion(major, value) {
  return value >= NEW_STYLE_MINOR ? `${major}.${value}.0` : `${major}.0.${value}`;
}

/**
 * Мелкое ли обновление с current до tag. Новая метка — любой шаг внутри своего X; прежняя —
 * как раньше: только своя X.Y (1.1.3 после 1.1.0 — да, 1.2.0 после 1.1.9 — нет).
 */
export function isSmallStep(tag, current) {
  const t = parseVersion(tag), c = parseVersion(current);
  if (t.major !== c.major) return false;
  if (t.newStyle) return true;
  return !c.newStyle && t.minor === c.minor;
}

/**
 * Следующий номер выпуска: +0.0001 после номера правки after (код сейчас; сам выпуск — ещё одна
 * правка, code-version.mjs) или после самой новой метки из tags, что больше; major — следующий
 * старший номер (X+1.0000). Ни того ни другого — после 1.3000. Возвращает метку "v1.3053.0".
 */
export function nextVersion(tags, { major = false, after = null } = {}) {
  const sorted = [...tags].filter((t) => SEMVER_TAG.test(t)).sort((a, b) => compareVersions(b, a));
  // Метка по-старому (v1.3.1) после перехода совпала бы с новой (v1.3001.0): какая новее —
  // старый и новый код решили бы по-разному. Выпускать дальше, не разобравшись, нельзя.
  for (let i = 1; i < sorted.length; i++) {
    if (compareVersions(sorted[i - 1], sorted[i]) === 0) throw new Error(`метки ${sorted[i - 1]} и ${sorted[i]} означают одну версию: метки по-старому (vX.Y.Z с Z>0) после перехода на X.YYYY не ставят`);
  }
  const latest = sorted[0] ?? "v1.3.0";
  const p = parseVersion(after && compareVersions(after, latest) > 0 ? after : latest);
  return `v${major ? encodeVersion(p.major + 1, 0) : encodeVersion(p.major, p.value + 1)}`;
}

/**
 * Номер из файла VERSION ("1.3001.0") — номер последнего выпуска; нет файла — "0.0.0". Версия
 * кода — console-core/code-version.mjs (метка + правки после неё), этот файл — её запасной ответ.
 */
export function versionFile(root) {
  const file = join(root, "VERSION");
  if (!existsSync(file)) return "0.0.0";
  return readFileSync(file, "utf8").trim().replace(/^v/, "") || "0.0.0";
}
