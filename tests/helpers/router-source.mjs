// Исходники роутера чатов Claude и управления компьютером для проверок по тексту. Роутер —
// корень claude-router/router.mjs и модули router-*.mjs, которые он собирает; управление
// компьютером — claude-router/computer.mjs и модули computer-*.mjs (карты — docs/ЧАТЫ.md,
// «Код роутера» и «Код управления компьютером»). Проверки исполнением импортируют модули сами,
// а сюда остаются проверки «такая строка есть / нет». Поменялся состав — правится одно место.
import { readFileSync } from "node:fs";

const read = (name) => readFileSync(new URL(`../../claude-router/${name}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");

/** Корень и модули с тем же началом имени, до которых доходят его импорты ./<prefix>-….mjs. */
function filesOf(root, prefix) {
  const seen = [root];
  const re = new RegExp(`\\bfrom "\\./(${prefix}-[\\w-]+\\.mjs)"`, "g");
  for (let i = 0; i < seen.length; i++) {
    for (const m of read(seen[i]).matchAll(re)) if (!seen.includes(m[1])) seen.push(m[1]);
  }
  return seen;
}

const joined = (files) => files.map((name) => `// ==== ${name}\n${read(name)}`).join("\n");

/** Файлы роутера и управления компьютером. */
export const ROUTER_FILES = filesOf("router.mjs", "router");
export const COMPUTER_FILES = filesOf("computer.mjs", "computer");

/** Весь роутер одним текстом: корень и модули, каждый со строкой-заголовком файла. */
export const routerSource = joined(ROUTER_FILES);
/** Всё управление компьютером одним текстом (computer-win.ps1 — отдельно). */
export const computerSource = joined(COMPUTER_FILES);
