// Ширина знаков в консоли агента на Windows — как её считает псевдоконсоль (ConPTY).
//
// ConPTY — сама терминал: программа (Claude Code) рисует в её буфер, а наружу ConPTY шлёт
// свою перерисовку, местами без позиционирования — строку во всю ширину и сразу следующую,
// полагаясь на перенос в конце строки. Если терминал, который это показывает, считает
// ширину знака иначе, текст встаёт не в те клетки: хвост строки съезжает на соседнюю, а то,
// что ConPTY считает уже стёртым или нетронутым, остаётся куском прежнего кадра. Так
// сообщение из Telegram с эмодзи в консоли окна рассыпалось и повторялось обрывками
// (опыт — tests/test-console-host.mjs, «ширина знаков как у ConPTY»).
//
// xterm.js по умолчанию считает по Юникоду 6: любой эмодзи (🔥, ✅, 👍) у него шириной 1,
// у ConPTY — 2. Знаки нулевой ширины (U+FE0F после ❤, соединитель U+200D, комбинируемые
// ударения) ConPTY ни с чем не склеивает: каждый занимает свою клетку. Поэтому невидимый
// терминал держателя и xterm.js в окне считают по таблице, снятой с настоящей ConPTY
// (console-host/measure-widths.mjs → conpty-widths.json): ширина 2 у знаков из таблицы,
// у остальных 1, склейки нет. Таблицу окну отдаёт держатель вместе со снимком экрана —
// та, по которой считает он сам (console-host/holder.mjs); то же правило на странице —
// AgentDash.consoleUnicode (web-panel/public/dash.js), равенство держит тест.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const WIDTHS_FILE = fileURLToPath(new URL("./conpty-widths.json", import.meta.url));

/** Ширина знака cp: 2 — в одном из диапазонов wide ([[от, до], …] по возрастанию), иначе 1. */
export function widthOf(wide, cp) {
  let lo = 0, hi = wide.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < wide[mid][0]) hi = mid - 1;
    else if (cp > wide[mid][1]) lo = mid + 1;
    else return 2;
  }
  return 1;
}

/**
 * Таблица ширин ConPTY и набор для term.unicode.register (xterm.js и @xterm/headless).
 * table — {version, wide}: её держатель отдаёт окну. version — имя набора с отпечатком
 * таблицы: держатели разных версий панели не путают свои таблицы в одном окне.
 * charProperties — упакованное значение xterm.js: ширина в битах 1–2, бит 0 «склеить с
 * прежним знаком» не ставится никогда.
 */
export function conptyUnicode(file = WIDTHS_FILE) {
  const { wide } = JSON.parse(readFileSync(file, "utf8"));
  const version = `liver-conpty-${createHash("sha256").update(JSON.stringify(wide)).digest("hex").slice(0, 12)}`;
  const width = (cp) => (cp < 32 ? 0 : widthOf(wide, cp));
  return {
    table: { version, wide },
    provider: { version, wcwidth: width, charProperties: (cp) => width(cp) << 1 },
  };
}
