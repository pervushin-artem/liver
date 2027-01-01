// Передача окна своей оболочке (shell/, docs/АРХИТЕКТУРА.md, «Своя оболочка окна»). Liver всегда запускается
// программой на Electron: она держит замок «одна копия», права администратора и ворота обновления. До своего окна
// она спрашивает здесь, кто его откроет:
// - окно оболочки уже открыто — показать его, что бы ни было выбрано: двух окон не бывает;
// - человек выбрал новое окно («Настройки») и его программа проверена на этом компьютере — запустить её и
//   дождаться знаков, что окно живо. Дождались — Electron выходит;
// - не дождались или любой сбой — программа оболочки завершается, неудача её номера запоминается, окно — Electron.
//
// Знаки пишет shell/host.mjs в файл LIVER_WINDOW_HANDOVER: имя каждого вопроса оболочки и чем кончился вход.
// login — цикл событий работает и значок поставлен; title — страница панели открылась; page — показана своя
// страница ошибки (сервер не поднялся — окно тут ни при чём); failed — страница не открылась или упала.

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { readJsonOrDefault } from "../console-core/fsutil.mjs";
import { readNewWindow } from "../console-core/i18n.mjs";
import { shellProfileDir } from "../console-core/platform/desktop.mjs";
import { listShellPids } from "../console-core/platform/desktop-processes.mjs";
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке
import { pidAlive } from "../console-core/platform/processes.mjs";
import { longLivedNode, nodeChildEnv } from "../console-core/platform/programs.mjs";
import { ensureWindowShell, noteWindowFailure, placedShell, windowShellStatus } from "../console-core/window-shell.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/**
 * Сколько ждать: start — от запуска до первого вопроса login (окно построено); login — ссылку входа, с подъёмом
 * сервера (сама оболочка ждёт до минуты, panel-link.mjs); load — страницу (у оболочки свой срок — 30 с, и о нём она
 * говорит вопросом failed).
 */
const LIMITS = Object.freeze({ start: 30_000, login: 90_000, load: 45_000 });
const POLL_MS = 100;
/** Завершённой программе — выйти; дольше её держит только драйвер. */
const EXIT_MS = 10_000;

const marksOf = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean);

/** Что значат знаки: done — окно живо, failure — нет, иначе этап, которого ждём. */
function read(marks, { hidden }) {
  if (marks.includes("title") || marks.includes("page")) return { done: true };
  if (marks.includes("failed")) return { failure: "the page did not open" };
  if (marks.includes("login") && hidden) return { done: true };
  return { stage: marks.includes("load") ? "load" : marks.includes("login") ? "login" : "start" };
}

/**
 * Запустить программу оболочки и дождаться живого окна. → null — окно открыто (или уже открытое показано: вторая
 * копия передаёт ему команду и выходит с кодом 0); строка — почему нет, программа при этом завершена.
 */
export async function openShellWindow({ program, folder, hidden = false, env = process.env, limits = LIMITS }) {
  const dir = mkdtempSync(join(tmpdir(), "liver-window-"));
  const file = join(dir, "marks");
  writeFileSync(file, "");
  const node = longLivedNode({ env });
  // Окно показывает сама программа; скрытый запуск спрятал бы и его.
  const child = spawn(program, [folder, ...(hidden ? ["--hidden"] : [])], {
    cwd: homedir(), detached: true, stdio: "ignore", windowsHide: false,
    env: { ...nodeChildEnv(env, { electron: node.electron }), LIVER_NODE: env.LIVER_NODE || node.program, LIVER_WINDOW_HANDOVER: file },
  });
  let exit = null;
  const gone = new Promise((done) => {
    child.once("error", (error) => { exit = { failure: error.message }; done(); });
    child.once("exit", (code, signal) => { exit = code === 0 ? {} : { failure: `exit code ${code ?? signal}` }; done(); });
  });
  try {
    for (let [stage, since] = ["start", Date.now()]; ;) {
      if (exit) return exit.failure ?? null;
      const seen = read(marksOf(file), { hidden });
      if (seen.done) return null;
      if (seen.stage && seen.stage !== stage) [stage, since] = [seen.stage, Date.now()];
      const failure = seen.failure ?? (Date.now() - since > limits[stage] ? `no window: ${stage}, ${limits[stage] / 1000} s` : null);
      if (failure) {
        child.kill("SIGKILL");
        await Promise.race([gone, pause(EXIT_MS, undefined, { ref: false })]);
        return failure;
      }
      await pause(POLL_MS);
    }
  } finally {
    child.unref();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** Держит ли место окна живая программа: файл связи (shell/src/instance.rs) остаётся и после её выхода. */
async function shellOpen(profile) {
  const contact = readJsonOrDefault(join(profile, "instance.json"), null);
  if (!contact || !pidAlive(contact.pid)) return false;
  return new Promise((done) => {
    const socket = net.connect({ host: "127.0.0.1", port: Number(contact.port), timeout: 2_000 });
    const end = (open) => { socket.destroy(); done(open); };
    socket.once("connect", () => end(true)).once("error", () => end(false)).once("timeout", () => end(false));
  });
}

/** Завершить оболочки этой копии Liver, которые место держат, а не отвечают. */
async function closeShells(root) {
  for (const pid of listShellPids(root)) { try { process.kill(pid); } catch { /* уже вышла */ } }
  for (const until = Date.now() + EXIT_MS; listShellPids(root).length && Date.now() < until;) await pause(POLL_MS);
}

/** Программа выбранного человеком окна или null: не выбрано, не стоит, не годится. */
async function chosenShell(env) {
  if (!readNewWindow(env)) return null;
  let { state } = windowShellStatus();
  // Поставила служба, которой экрана не видно, или установщик: проверка — до первого окна, на месте и без сети.
  if (state === "unchecked") ({ state } = await ensureWindowShell({ engine: null, env }));
  return state === "ready" ? placedShell() : null;
}

/**
 * Отдать окно оболочке. true — окно открыто ею, этой программе выйти; false — открывать своё. Не бросает.
 * deps — подмены: open (openShellWindow), busy, chosen, placed, close, note.
 */
export async function handOverWindow({ hidden = false, root = ROOT, env = process.env, log = () => {}, deps = {} } = {}) {
  const {
    open = openShellWindow, busy = () => shellOpen(shellProfileDir({ env })), chosen = () => chosenShell(env),
    placed = () => placedShell({ any: true }), close = () => closeShells(root), note = noteWindowFailure,
  } = deps;
  const ask = (program) => open({ program, folder: join(root, "shell"), hidden, env });
  try {
    if (await busy()) {
      const program = placed();
      const refused = program ? await ask(program) : "no program";
      if (!refused) return true;
      log(`window: the open window did not answer: ${refused}`);
      await close();
    }
    const program = await chosen();
    if (!program) return false;
    const failure = await ask(program);
    if (!failure) return true;
    log(`window: ${failure}`);
    note(failure);
  } catch (error) { log(`window: ${error?.stack ?? error}`); }
  return false;
}
