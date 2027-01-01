// Передача окна своей оболочке (shell/, docs/АРХИТЕКТУРА.md, «Своя оболочка окна»). Liver всегда запускается
// программой на Electron: она держит замок «одна копия», права администратора и ворота обновления. До своего окна
// она спрашивает здесь, кто его откроет:
// - окно оболочки уже открыто — показать его, что бы ни было выбрано: двух окон не бывает;
// - человек выбрал новое окно («Настройки») и его программа проверена на этом компьютере — поднять сервер панели,
//   запустить её, дождаться окна на экране и ещё немного посмотреть, не упадёт ли. Дождались — Electron выходит;
// - не дождались или любой сбой — программа оболочки завершается, окно — Electron, и человек узнаёт почему.
// Чем кончались прошлые открытия и когда новое окно больше не пробуют — console-core/window-runs.mjs.
//
// Знаки — строки файла LIVER_WINDOW_HANDOVER. Сама программа окна пишет shown: окно с открывшейся страницей на экране,
// при запуске значком — значок стоит и Node отвечает (shell/src/handover.rs). shell/host.mjs — имя каждого вопроса
// (видно, на чём остановилось) и «broken {…}»: окна не будет.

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
import { createWindowRuns } from "../console-core/window-runs.mjs";
import { ensureWindowShell, placedShell, windowShellStatus } from "../console-core/window-shell.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** От запуска до окна на экране. Сервер панели к этому времени поднят, на страницу у самой оболочки 30 с. */
const LIMIT_MS = 60_000;
/** Сколько смотреть за показанным окном: сбой видеокарты или движка роняет его в первые секунды. */
const SETTLE_MS = 10_000;
const POLL_MS = 100;
/** Завершённой программе — выйти; дольше её держит только драйвер. */
const EXIT_MS = 10_000;
/** Дольше этого между двумя взглядами — компьютер спал, а не окно молчало. */
const ASLEEP_MS = 1_000;

/** Сколько прошло, пока компьютер не спал: сон и перевод часов не в счёт. */
export function awake(now = () => performance.now()) {
  let last = now();
  let total = 0;
  return () => {
    const moment = now();
    total += Math.min(moment - last, ASLEEP_MS);
    last = moment;
    return total;
  };
}

/**
 * Запустить программу оболочки и дождаться живого окна. → null — окно открыто (или уже открытое показано: вторая
 * копия передаёт ему команду и выходит с кодом 0); иначе — { reason, kind } (window-runs.mjs), программа завершена.
 * hurry() — человек нажал значок ещё раз: не присматривать за показанным окном дольше.
 */
export async function openShellWindow({ program, folder, hidden = false, env = process.env, hurry = () => false, limitMs = LIMIT_MS, settleMs = SETTLE_MS }) {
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
  const stop = async (failure) => {
    if (!exit) child.kill("SIGKILL");
    await Promise.race([gone, pause(EXIT_MS, undefined, { ref: false })]);
    return failure;
  };
  try {
    const waited = awake();
    for (let shownAt = null; ;) {
      const ended = exit; // до знаков: последний она пишет перед самым выходом
      const marks = readFileSync(file, "utf8").split("\n").slice(0, -1);
      const broken = marks.find((mark) => mark.startsWith("broken "));
      if (broken) {
        const { reason, silent } = JSON.parse(broken.slice("broken ".length));
        return await stop({ reason: String(reason), kind: silent ? "silent" : "sure" });
      }
      if (marks.includes("shown")) shownAt ??= waited();
      if (ended) return ended.failure ? { reason: ended.failure, kind: shownAt === null ? "sure" : "crash" } : null;
      if (shownAt === null) {
        if (waited() > limitMs) return await stop({ reason: `no window in ${limitMs / 1000} s: ${marks.at(-1) ?? "no questions"}`, kind: "silent" });
      } else if (hurry() || waited() - shownAt > settleMs) return null;
      await pause(POLL_MS);
    }
  } catch (error) { return await stop({ reason: String(error?.message ?? error), kind: "sure" }); } finally {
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

/** Завершить оболочки этой копии Liver, которые место держат, а не отвечают: просьбу такая могла бы и не услышать. */
async function closeShells(root) {
  for (const pid of listShellPids(root)) { try { process.kill(pid, "SIGKILL"); } catch { /* уже вышла */ } }
  for (const until = Date.now() + EXIT_MS; listShellPids(root).length && Date.now() < until;) await pause(POLL_MS);
}

/** Открывать ли новым окном: человек его выбрал, и его программа этому компьютеру годится или ещё не проверена. */
const chosenNew = (env) => readNewWindow(env) && ["ready", "unchecked"].includes(windowShellStatus().state);

/** Программа выбранного окна: { program } или { reason } — не годится. Не проверена (её поставили без экрана или установщиком) — проверка на месте и без сети. */
async function readyShell(env) {
  let status = windowShellStatus();
  if (status.state === "unchecked") status = await ensureWindowShell({ engine: null, env });
  return status.state === "ready" ? { program: placedShell() } : { reason: [status.reason ?? status.state, status.detail].filter(Boolean).join(": ") };
}

/**
 * Отдать окно оболочке. → { opened: true } — оно открыто ею, этой программе выйти; { opened: false, untold } —
 * открывать своё и сказать человеку, почему не новое: { final, reason } или null. Не бросает.
 * asked() — человек нажал значок ещё раз, пока решалось: показать окно и при запуске значком. server() — поднять
 * сервер панели. deps — подмены: open (openShellWindow), busy, chosen, ready, placed, close, runs.
 */
export async function handOverWindow({ hidden = false, asked = () => false, server = async () => {}, root = ROOT, env = process.env, log = () => {}, deps = {} } = {}) {
  const {
    open = openShellWindow, busy = () => shellOpen(shellProfileDir({ env })), chosen = () => chosenNew(env), ready = () => readyShell(env),
    placed = () => placedShell({ any: true }), close = () => closeShells(root), runs = createWindowRuns({ env }),
  } = deps;
  const failed = (failure) => { log(`window: ${failure.reason}`); runs.count(failure); };

  async function give(quiet) {
    const ask = (program) => open({ program, folder: join(root, "shell"), hidden: quiet, env, hurry: asked });
    if (await busy()) {
      const program = placed();
      const refused = program ? await ask(program) : { reason: "no program to call it" };
      if (!refused) return true;
      await close();
      failed({ reason: `the open window did not answer: ${refused.reason}`, kind: "crash" });
    } else {
      const ended = runs.ended();
      if (ended && pidAlive(ended.pid)) await close(); // жива, но не отвечает
      if (ended) failed(ended);
    }
    if (!chosen()) return false;
    // Сервер не поднялся — новое окно тут ни при чём: ошибку и «Попробовать снова» покажет прежнее.
    try { await server(); } catch (error) { log(`window: no server: ${error?.message ?? error}`); return false; }
    const { program, reason } = await ready();
    if (!program) { runs.tell(reason); return false; }
    const failure = await ask(program);
    if (failure) { failed(failure); return false; }
    runs.opened();
    return true;
  }

  try {
    // Второй раз — показать окно: нажатый значок застал передачу.
    if (await give(hidden) && (!asked() || await give(false))) return { opened: true };
  } catch (error) { log(`window: ${error?.stack ?? error}`); }
  try { return { opened: false, untold: runs.takeUntold() }; } catch { return { opened: false, untold: null }; }
}
