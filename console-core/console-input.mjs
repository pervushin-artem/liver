// Доставка строк в консоли агентов — до подтверждения, на всех системах. То же, что у супервизора
// PowerShell — panel/console-input.ps1: те же имена файлов, та же пауза повтора (console-retry.json),
// та же давность квитанции. Саму строку печатает input консолей этой системы (platform/consoles.mjs).
//
// Источник (расписание, ящик таймеров, пробуждение) отмечает доставку только по ответу sent, а до
// него повторяет попытки. Ровно один раз:
// - на ключ — одна попытка в воздухе;
// - квитанция снимается, только когда источник записал свою отметку (confirm): не записалась —
//   квитанция переживает и перезапуск службы;
// - исход неясен (Enter мог уйти) — ввод сам не повторяется: решает источник, а пометка рядом с
//   файлом ввода держит это решение и после перезапуска;
// - файл ввода без квитанции — печатает помощник прежней службы: ждём, пока он не кончит.
//
// Цикл событий ввод не держит: start только начинает попытку, итог виден в state.

import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { inputFiles, unknown } from "./console-line.mjs";
import { consoleRetryDelayMs } from "./console-retry.mjs";
import { writeFileAtomic } from "./fsutil.mjs";

/** Квитанция и пометка «неясно» старше — от прошлого срабатывания того же ключа. */
export const RECEIPT_FRESH_MS = 2 * 3600_000;
/** Дольше помощник не живёт: 30 с ждёт консоль, остальное — старт PowerShell и печать. */
export const IN_FLIGHT_MS = 150_000;
/** Брошенные файлы ввода старше — мусор. */
const LEFTOVER_MS = 24 * 3600_000;

const ageOf = (file, now) => { try { return now - statSync(file).mtimeMs; } catch { return Infinity; } };

/** consoles — createConsoles(); log(текст) — журнал службы. */
export function createConsoleInputs({ consoles, now = Date.now, log = () => {} }) {
  const entries = new Map(); // ключ → { dir, files, text, phase, failures, retryAt, problem, dropped, running }

  const pathsOf = (dir, key) => { const files = inputFiles(dir, key); return { ...files, unclear: `${files.file}.unclear` }; };
  function remove(file) {
    try { rmSync(file, { force: true }); } catch (error) { log(`console input: ${file}: ${error.message}`); }
  }
  const forget = (files) => { for (const file of Object.values(files)) remove(file); };

  /** Брошенное в каталоге: служба упала посреди попытки, а источник больше не повторяет ввод. */
  function sweep(dir) {
    const busy = new Set([...entries.values()].flatMap((entry) => Object.values(entry.files)));
    let names;
    try { names = readdirSync(dir); } catch { return; } // каталога ещё нет — и брошенного нет
    for (const name of names) {
      const file = join(dir, name);
      if (name.startsWith("panel-prompt-") && !busy.has(file) && ageOf(file, now()) > LEFTOVER_MS) remove(file);
    }
  }

  async function attempt(key, entry, agent, notAfter) {
    let answer;
    try { answer = await consoles.input(agent, entry.text, { dir: entry.dir, key, notAfter }); } catch (error) { answer = unknown(error.message); } // input исключений не обещал: где он упал, не узнать
    const { result, problem } = answer;
    entry.running = null;
    if (entry.dropped) { entries.delete(key); forget(entry.files); return; }
    entry.problem = problem;
    entry.phase = result;
    if (result === "failed") entry.retryAt = now() + consoleRetryDelayMs(++entry.failures);
    if (result !== "unknown") return;
    try { writeFileAtomic(entry.files.unclear, problem); } catch (error) { log(`console input: ${entry.files.unclear}: ${error.message}`); }
  }

  const inputs = {
    /**
     * Где ввод сейчас; попыток не начинает:
     * - none — такого нет;
     * - pending — печатается;
     * - sent — напечатано: снят с учёта, квитанция ждёт отметки источника (confirm);
     * - failed — попытка только что не удалась (problem — почему); дальше waiting — пауза, ready — пора повторить;
     * - unknown — мог напечататься: источник либо подтверждает (confirm), либо отказывается (drop).
     */
    state(key) {
      const entry = entries.get(key);
      if (!entry) return "none";
      if (entry.running) return "pending";
      if (entry.phase === "typed") { entries.delete(key); return "sent"; }
      if (entry.phase === "failed") { entry.phase = "waiting"; return "failed"; }
      if (entry.phase === "unknown") return "unknown";
      return now() < entry.retryAt ? "waiting" : "ready";
    },
    /** Почему не удалась последняя попытка. */
    problem: (key) => entries.get(key)?.problem ?? "",
    /**
     * Попытка — когда state ответил none или ready, а агент простаивает. agent — как у input консолей,
     * dir — каталог агента, notAfter (ISO) — позже не печатать. Ответ: pending; sent — уже напечатано
     * прежней службой; unknown — у неё исход остался неясным; waiting — повторять рано.
     */
    start(key, agent, dir, text, { notAfter = "" } = {}) {
      let entry = entries.get(key);
      if (entry) {
        const state = inputs.state(key);
        if (state !== "ready") return state === "failed" ? "waiting" : state;
      } else {
        const files = pathsOf(dir, key);
        if (ageOf(files.receipt, now()) <= RECEIPT_FRESH_MS) return "sent";
        entry = { dir, files, text, phase: "", failures: 0, retryAt: 0, problem: "", dropped: false, running: null };
        if (ageOf(files.unclear, now()) <= RECEIPT_FRESH_MS) { entries.set(key, { ...entry, phase: "unknown" }); return "unknown"; }
        if (ageOf(files.file, now()) <= IN_FLIGHT_MS) return "pending";
        forget(files);
        sweep(dir);
        entries.set(key, entry);
      }
      entry.running = attempt(key, entry, agent, notAfter);
      return "pending";
    },
    /** Источник записал отметку о доставке: файлы и учёт больше не нужны. */
    confirm(key, dir) { inputs.drop(key); forget(pathsOf(dir, key)); },
    /** Источник отказался от ввода. Печатается — файлы уберутся, когда попытка кончится. */
    drop(key) {
      const entry = entries.get(key);
      if (!entry) return;
      if (entry.running) { entry.dropped = true; return; }
      entries.delete(key);
      forget(entry.files);
    },
    /** Дождаться начатых попыток: остановка службы, проверки. */
    settled: () => Promise.all([...entries.values()].map((entry) => entry.running)),
  };
  return inputs;
}
