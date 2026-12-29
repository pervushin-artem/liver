// Код супервизора Windows для тестов-сканеров: panel/launch-all.ps1 и модули
// panel/supervisor-*.ps1, которые он подключает точкой, — одним текстом в его порядке.
// Граница файла — строка «# --- panel/<имя>». Модуль, который лежит в panel, но не подключён, —
// ошибка: тест проверял бы не тот код, что работает. Пара PowerShell — tests/helpers/SupervisorSource.ps1.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const read = (root, rel) => readFileSync(join(root, rel), "utf8").replace(/^\uFEFF/, "");

/** Файлы супервизора относительно корня репозитория: launch-all.ps1 и подключаемые им модули. */
export function supervisorFiles(root) {
  const launchAll = read(root, "panel/launch-all.ps1");
  const names = [...launchAll.matchAll(/^\. \(Join-Path \$PSScriptRoot '(supervisor-[\w-]+\.ps1)'\)/gm)].map((m) => m[1]);
  const present = readdirSync(join(root, "panel")).filter((f) => /^supervisor-.*\.ps1$/.test(f));
  const missing = present.filter((f) => !names.includes(f));
  if (!names.length || missing.length) throw new Error(`launch-all.ps1 не подключает модули супервизора: ${missing.join(", ") || "ни одного"}`);
  return ["panel/launch-all.ps1", ...names.map((f) => `panel/${f}`)];
}

/** Весь код супервизора одним текстом. */
export function supervisorSource(root) {
  return supervisorFiles(root).map((rel) => `# --- ${rel}\n${read(root, rel)}`).join("\n");
}
