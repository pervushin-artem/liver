// Замер ширины знаков в псевдоконсоли Windows (ConPTY): сколько клеток экрана занимает
// каждый знак Юникода. Пишет console-core/conpty-widths.json — таблицу, по которой
// невидимый терминал держателя и xterm.js в окне ставят знаки в те же клетки, что и
// ConPTY (console-core/console-width.mjs, почему — там же).
//
// Запуск (Windows, библиотеки консолей установлены): node console-host/measure-widths.mjs
// Знаки печатаются в псевдоконсоль по одному; после каждого программа спрашивает у консоли
// позицию курсора (CSI 6n). Весь Юникод — несколько минут.

import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { WIDTHS_FILE } from "../console-core/console-width.mjs";
import { loadRuntime } from "./runtime.mjs";

const run = promisify(execFile);
const SELF = fileURLToPath(import.meta.url);
const COLS = 200;

/** Внутри псевдоконсоли: напечатать каждую строку и записать ширину по ответу консоли. */
async function probe(input, output) {
  const strings = JSON.parse(readFileSync(input, "utf8"));
  process.stdin.setRawMode(true);
  process.stdin.resume();
  let buffer = "", waiting = null;
  process.stdin.on("data", (data) => {
    buffer += data.toString("latin1");
    const m = /\x1b\[(\d+);(\d+)R/.exec(buffer);
    if (!m || !waiting) return;
    buffer = buffer.slice(m.index + m[0].length);
    const done = waiting;
    waiting = null;
    done((Number(m[1]) - 1) * COLS + Number(m[2]) - 1);
  });
  const widths = [];
  for (const text of strings) widths.push(await new Promise((r) => { waiting = r; process.stdout.write(`\x1b[1;1H\x1b[J${text}\x1b[6n`); }));
  writeFileSync(`${output}.tmp`, JSON.stringify(widths));
  renameSync(`${output}.tmp`, output);   // посредник ждёт файл: целиком или никак
  process.exit(0);
}

/**
 * Посредник в отдельном процессе: псевдоконсоль с замером, ответ — файлом. Процесс выходит
 * сам: ConPTY в node-pty держит цикл событий и после выхода программы, а закрытие
 * псевдоконсоли с выходом процесса убирает и программу внутри неё.
 */
async function host(input, output) {
  const { pty } = loadRuntime();
  const child = pty.spawn(process.execPath, [SELF, "--probe", input, output], { cols: COLS, rows: 5, cwd: dirname(input), env: process.env });
  child.onData(() => {});
  // Выход программы node-pty под ConPTY сообщает не всегда: ждём файл с ответом.
  for (let i = 0; i < 6000 && !existsSync(output); i++) await new Promise((r) => setTimeout(r, 100));
  process.exit(existsSync(output) ? 0 : 1);
}

/** Ширины строк strings (клеток) в настоящей псевдоконсоли этой Windows. */
export async function measure(strings) {
  const dir = mkdtempSync(join(tmpdir(), "liver-widths-"));
  try {
    const input = join(dir, "in.json"), output = join(dir, "out.json");
    writeFileSync(input, JSON.stringify(strings));
    await run(process.execPath, [SELF, "--host", input, output], { windowsHide: true, timeout: 660_000 });
    return JSON.parse(readFileSync(output, "utf8"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

async function main() {
  // Управляющие знаки (до U+00A0) и половинки суррогатных пар не печатаются.
  const points = [];
  for (let cp = 0xa0; cp <= 0x10ffff; cp++) if (cp < 0xd800 || cp > 0xdfff) points.push(cp);
  // Каждый знак — отдельно и после «a»: одиночный знак без основы консоль могла бы склеить с
  // прежним, а сумма куска не отличила бы 0 + 2 от 1 + 1. Знак, который консоль склеила
  // (ширина 0), — отказ: таблица его не опишет.
  const measured = await measure(points.map((cp) => `a${String.fromCodePoint(cp)}`));
  const width = new Map(points.map((cp, i) => [cp, measured[i] - 1]));
  const wide = [];
  for (const cp of points) {
    const w = width.get(cp);
    if (w !== 1 && w !== 2) throw new Error(`U+${cp.toString(16)}: ширина ${w}`);
    if (w !== 2) continue;
    const last = wide.at(-1);
    if (last && last[1] === cp - 1) last[1] = cp; else wide.push([cp, cp]);
  }
  // Диапазон на строку: правку таблицы видно в git построчно.
  writeFileSync(WIDTHS_FILE, `{"wide": [\n${wide.map(([a, b]) => `  [${a}, ${b}]`).join(",\n")}\n]}\n`);
  process.stdout.write(`${wide.length} диапазонов широких знаков → ${WIDTHS_FILE}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === SELF) {
  if (process.argv[2] === "--probe") await probe(process.argv[3], process.argv[4]);
  else if (process.argv[2] === "--host") await host(process.argv[3], process.argv[4]);
  else await main();
}
