// Исходник моста Codex для проверок по тексту (что код вообще делает и где). Мост — корень
// codex-bridge/bridge.mjs и его модули (список — в шапке bridge.mjs); проверки исполнением
// импортируют модули сами (фабрики create… с подставными зависимостями), а сюда остаются
// проверки «такая строка в мосте есть / нет». Поменялся состав моста — правится одно место.
import { readFileSync } from "node:fs";

const read = (name) => readFileSync(new URL(`../../codex-bridge/${name}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");

/** Файлы моста: корень и модули, которые он собирает (по его импортам ./…-модулей моста). */
export const BRIDGE_FILES = (() => {
  const root = read("bridge.mjs");
  const header = root.slice(0, root.indexOf("\nimport "));
  return ["bridge.mjs", ...[...header.matchAll(/^\/\/\s+([\w-]+\.mjs)\s+—/gm)].map((m) => m[1]), "bridge-util.mjs", "bridge-texts.mjs", "bridge-wiring.mjs"];
})();

/** Текст одного файла моста. */
export const bridgeFile = (name) => read(name);

/** Весь мост одним текстом: корень и модули, каждый со строкой-заголовком файла. */
export const bridgeSource = BRIDGE_FILES.map((name) => `// ==== ${name}\n${read(name)}`).join("\n");
