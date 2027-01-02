// QR-код ссылки: картинкой для страницы (server-guard.mjs) и знаками для терминала (cli-setup.mjs).
// Кодировщик — web-panel/vendor (MIT); в браузер сторонний скрипт не попадает.

import { createRequire } from "node:module";

const qrcode = createRequire(import.meta.url)("./vendor/qrcode-generator.cjs");
/** Светлые поля вокруг кода: без них телефон его не находит. */
const QUIET = 4;

/** { size, dark(row, col) } — с полями. */
function matrix(text) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const inside = (at) => at >= QUIET && at < count + QUIET;
  return { size: count + QUIET * 2, dark: (row, col) => inside(row) && inside(col) && qr.isDark(row - QUIET, col - QUIET) };
}

export function qrSvg(text) {
  const { size, dark } = matrix(text);
  let path = "";
  for (let row = 0; row < size; row++) for (let col = 0; col < size; col++) if (dark(row, col)) path += `M${col} ${row}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

/** Строка терминала — два ряда кода: верхний цветом знака «▀», нижний фоном. Цвета заданы явно: тема терминала бывает и тёмной. */
export function qrText(text) {
  const { size, dark } = matrix(text);
  const colour = (row, col) => (dark(row, col) ? 16 : 231);
  const lines = [];
  for (let row = 0; row < size; row += 2) {
    let line = "";
    for (let col = 0; col < size; col++) line += `\x1b[38;5;${colour(row, col)};48;5;${colour(row + 1, col)}m▀`;
    lines.push(`${line}\x1b[0m`);
  }
  return lines.join("\n");
}
