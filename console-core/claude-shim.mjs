// Запуск claude внутри консоли tmux (общий режим на Linux и macOS):
//   node console-core/claude-shim.mjs <файл задания>
// Окружение агенту передаётся файлом, а не через tmux: новая сессия tmux получает
// окружение СЕРВЕРА tmux (поднятого первым агентом), а `-e` положил бы значения в
// командную строку, видную всем через ps. Файл задания (0600, каталог 0700) читается и
// сразу удаляется. stderr claude — в launch.log, как у лаунчера Windows; экран (TUI) —
// терминал tmux. Код выхода — в файле exitFile для лаунчера.

import { spawn } from "node:child_process";
import "./platform/exec-search.mjs";
import { appendFileSync, closeSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { stripBom, writeFileAtomic } from "./fsutil.mjs";

import { isMain } from "./platform/is-main.mjs";
const stamp = () => new Date().toISOString().slice(0, 19);

/**
 * Окружение claude — из задания, но терминал — консоли: TERM, TMUX и TMUX_PANE ставит tmux,
 * а у службы systemd своего TERM нет, и экран claude не знал бы, куда рисует.
 */
export function shimEnv(specEnv, paneEnv = process.env) {
  const env = { ...specEnv };
  for (const name of ["TMUX", "TMUX_PANE", "TERM"]) {
    if (paneEnv[name]) env[name] = paneEnv[name];
    else delete env[name];
  }
  env.TERM ||= "xterm-256color";
  return env;
}

/** Жив ли процесс: EPERM — жив, но чужой (номер переиспользован — для нас всё равно «не тот»). */
const processAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };

export function runShim(file, {
  spawnChild = spawn, exit = (code) => process.exit(code), signals = process, paneEnv = process.env,
  alive = processAlive, every = (fn, ms) => setInterval(fn, ms).unref(),
} = {}) {
  const spec = JSON.parse(stripBom(readFileSync(file, "utf8")));
  rmSync(file, { force: true });
  // Дерево claude растёт от этого процесса, а не от лаунчера (консоль — у сервера tmux):
  // по этому номеру служба ищет фоновую работу и считает память агента.
  if (spec.pidFile) { try { writeFileAtomic(spec.pidFile, String(process.pid)); } catch { /* без него память занижена */ } }
  const err = openSync(spec.log, "a");
  const note = (line) => { try { appendFileSync(spec.log, `[${stamp()}] ${line}\n`); } catch { /* журнал не обязателен */ } };
  let finished = false;
  const done = (code, signal) => {
    if (finished) return;
    finished = true;
    closeSync(err);
    note(`claude exited with code ${code ?? "-"}${signal ? ` (${signal})` : ""}`);
    try { writeFileAtomic(spec.exitFile, JSON.stringify({ code, signal: signal ?? null, at: new Date().toISOString() })); } catch { /* лаунчер увидит конец по сессии */ }
    exit(code ?? 1);
  };
  const child = spawnChild(spec.argv[0], spec.argv.slice(1), { windowsHide: true, cwd: spec.cwd, env: shimEnv(spec.env, paneEnv), stdio: ["inherit", "inherit", err] });
  // tmux — свой сервер, вне группы процессов лаунчера: убили лаунчер (SIGKILL службы, нехватка
  // памяти) — claude остался бы отвечать в Telegram, а панель показывала бы агента закрытым.
  if (spec.launcherPid) {
    every(() => {
      if (alive(spec.launcherPid)) return;
      note(`лаунчер pid ${spec.launcherPid} пропал — закрываю claude`);
      try { child.kill("SIGHUP"); } catch { /* уже вышел */ }
    }, 2000);
  }
  // tmux kill-session шлёт SIGHUP всей группе; на случай, если claude в своей группе, — передать.
  for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"]) signals.on(signal, () => { try { child.kill(signal); } catch { /* уже вышел */ } });
  child.on("error", (error) => { note(`claude не запустился: ${error.message}`); done(127, null); });
  child.on("exit", (code, signal) => done(code, signal));
  return child;
}

const realPath = (path) => { try { return realpathSync.native(path); } catch { return null; } };
if (isMain(import.meta.url)) {
  if (process.argv.length !== 3) {
    console.error("использование: node claude-shim.mjs <файл задания>");
    process.exit(2);
  }
  runShim(process.argv[2]);
}
