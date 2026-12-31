// Строка в консоль агента: что можно набрать, где лежат файл ввода и квитанция и порядок самого
// ввода. Одни правила у всех, кто печатает: tmux на Linux и macOS (platform/consoles.mjs), держатель
// консоли внутри Liver (console-host/holder.mjs) и будильник Windows (panel/wake-agent.ps1 — свой код,
// те же правила; сверяют tests/test-claude-shared.mjs и tests/test-console-input.mjs).

import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** После «стереть строку»: Ctrl+U, пришедший одним куском с текстом, программа приняла бы за вставку. */
export const CLEAR_DELAY_MS = 120;
/** Перед Enter: экран агента успевает вставить текст в поле ввода, иначе Enter отправит пустую строку. */
export const ENTER_DELAY_MS = 700;

/**
 * Строка, которую безопасно набрать в консоль Claude Code. Текст бывает чужим (задание
 * таймера пишет сам агент, а его могла подучить пересланная страница), а консоль — это
 * клавиатура: одиночный \r — Enter, ESC и Ctrl-сочетания — команды экрана, строка с «!» —
 * команда оболочки мимо разрешений, «/» — команда Claude Code, «#» — запись в память.
 * Поэтому: все управляющие знаки (C0, C1, DEL, разделители строк Unicode) — пробел, одна
 * строка, и чужой текст никогда не начинает строку.
 */
export function consoleLine(text) {
  const line = String(text ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return /^[!/#&@\\]/.test(line) ? `Панель: ${line}` : line;
}

/**
 * Файл ввода, квитанция и пометка «исход неясен» по ключу источника («schedule|…», «timer|…») в каталоге агента. Имя — из
 * хэша ключа и то же, что у супервизора PowerShell (Get-ConsoleInputPaths, panel/console-input.ps1):
 * сменившая его служба находит квитанцию и не печатает строку второй раз.
 */
export function inputFiles(dir, key) {
  const file = join(dir, `panel-prompt-${createHash("sha256").update(String(key), "utf8").digest("hex").slice(0, 24)}.txt`);
  return { file, receipt: `${file}.sent`, unclear: `${file}.unclear` };
}
/** Пометка «исход неясен» того же ввода — по пути его квитанции. */
export const unclearOf = (receipt) => receipt.replace(/\.sent$/, ".unclear");

const PATH_MAX = 1024;
/** Локальный абсолютный путь — не сетевой (\\server\…). */
export const isLocalPath = (path) => typeof path === "string" && path.length > 0 && path.length <= PATH_MAX && isAbsolute(path) && !/^[\\/]{2}/.test(path);
/** Путь квитанции, который можно принять от другого процесса: локальный и с именем из inputFiles. */
export const isReceiptPath = (path) => isLocalPath(path) && /[\\/]panel-prompt-[0-9a-f]{24}\.txt\.sent$/.test(path);

/**
 * Итог ввода: typed — напечатано (Enter нажат); failed — точно нет, можно повторить; unknown —
 * неизвестно: Enter мог уйти, поэтому сам собой такой ввод не повторяется (console-input.mjs).
 */
export const typed = (problem = "") => ({ result: "typed", problem });
export const failed = (problem) => ({ result: "failed", problem });
export const unknown = (problem) => ({ result: "unknown", problem });

/**
 * Срок ввода (ISO): раньше из двух — просьбы (notAfter, бывает "") и ms от этого мига. Считается, когда
 * ввод ставят в очередь: иначе строка, прождавшая чужие вводы, напечаталась бы агенту, который уже занят.
 */
export function deadline(notAfter, ms, now = Date.now()) {
  const own = now + ms;
  return notAfter && !(Date.parse(notAfter) > own) ? notAfter : new Date(own).toISOString();
}

/** Срок прошёл? Непонятный — тоже «поздно». */
export const tooLate = (notAfter, now = Date.now()) => Boolean(notAfter) && !(now <= Date.parse(notAfter));

export const lateText = (notAfter) => `too late: the input was allowed until ${notAfter}`;

/**
 * Ответ work, а настал срок ввода раньше — onLate(). Срок у ввода один на всё, что бывает до печати
 * (очередь, время запуска процесса, вопрос источнику): просящий ждёт ответа до него и ещё немного на
 * саму печать, и опоздавший отказ был бы для него «неизвестно». Срока нет ("") — ждать work.
 */
export async function beforeDeadline(work, notAfter, onLate, now = Date.now) {
  if (!notAfter) return work;
  let timer;
  const late = new Promise((done) => { timer = setTimeout(done, Math.min(Math.max(0, Date.parse(notAfter) - now()), 2 ** 31 - 1)); }).then(onLate);
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

/** Столько ждут ответа «агент всё ещё простаивает»: очередь его консоли в это время стоит. */
export const READY_MS = 10_000;

/** Вопрос источника «агент всё ещё простаивает?» (ready, может ответить обещанием) — отказом печатать или "". */
export async function refusalOf(ready, { ms = READY_MS } = {}) {
  if (!ready) return "";
  let timer;
  const silence = new Promise((done) => { timer = setTimeout(done, ms, "no answer whether the agent is idle"); });
  try { return await Promise.race([Promise.resolve(ready()).then((idle) => (idle ? "" : "the agent is not idle any more")), silence]); } finally { clearTimeout(timer); }
}

/**
 * Один ввод: стереть строку, набрать текст, подождать, Enter, записать квитанцию. Вызывающий держит
 * очередь консоли — второй ввод того же ключа дождётся её и увидит квитанцию первого.
 * keys: clear(), text(строка), enter() — печатают; refusal() — почему сейчас печатать нельзя, иначе "";
 * ready(over) — то же долгим вопросом, один раз перед самой печатью (не обязателен); over() — срок вышел,
 * ответа уже не ждут.
 * notAfter (ISO) — позже не печатать; ответа ready после него не ждут.
 */
export async function typeOnce(keys, { text, receipt = "", notAfter = "" }, { now = Date.now, pause = sleep } = {}) {
  const line = consoleLine(text);
  if (!line) return failed("nothing to type");
  if (receipt && existsSync(receipt)) return typed("already typed, the receipt is present");
  const late = () => (tooLate(notAfter, now()) ? lateText(notAfter) : "");
  let over = false;
  try {
    let refusal = late() || keys.refusal();
    if (!refusal && keys.ready) refusal = await beforeDeadline(keys.ready(() => over), notAfter, () => { over = true; return lateText(notAfter); }, now) || late() || keys.refusal();
    if (!refusal) {
      await keys.clear();
      await pause(CLEAR_DELAY_MS);
      await keys.text(line);
      await pause(ENTER_DELAY_MS);
      refusal = keys.refusal();
    }
    if (refusal) return failed(refusal);
  } catch (error) { return failed(error.message); } // Enter не нажат: набранное сотрёт следующий ввод
  try { await keys.enter(); } catch (error) { return error.refused ? failed(error.message) : unknown(error.message); }
  if (!receipt) return typed();
  try { writeFileSync(receipt, new Date(now()).toISOString(), { mode: 0o600 }); } catch (error) { return typed(`receipt not written: ${error.message}`); }
  return typed();
}
