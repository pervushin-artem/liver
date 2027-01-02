// Закрыть окно Liver, которое работает с правами администратора, а могло бы с обычными: его открыл код, где права
// доставались и окну. Зовёт перезапуск панели (restart.mjs) перед тем, как открыть окно снова, — иначе новая копия
// программы показала бы то же окно. Свою оболочку просим выйти саму, Electron просьбы не знает: сначала убираем его
// значок у часов, иначе после завершения он остался бы рядом с новым.

import { dirname, join } from "node:path";
import net from "node:net";

import { readJsonOrDefault } from "../console-core/fsutil.mjs";
import { overridden, processElevated } from "../console-core/elevation.mjs";
import { shellProfileDir } from "../console-core/platform/desktop.mjs";
import { listShellPids } from "../console-core/platform/desktop-processes.mjs";
import { pidAlive } from "../console-core/platform/processes.mjs";
import { dropTrayIcons, integrityLevels } from "../console-core/platform/window-rights.mjs";
import { forgetWindowRun } from "../console-core/window-mark.mjs";
import { desktopAppPids } from "../install/install-desktop.mjs";
import { DESKTOP_DIR } from "./open-panel.mjs";

const EXIT_MS = 10_000;
const ASK_MS = 3_000;
const POLL_MS = 200;

/** Просьба выйти — тем же путём, каким вторая копия оболочки говорит с первой (shell/src/instance.rs). */
function askToQuit({ port, secret }) {
  return new Promise((done) => {
    const socket = net.connect({ host: "127.0.0.1", port: Number(port), timeout: ASK_MS }, () => socket.write(`${secret} quit\n`));
    for (const event of ["data", "error", "timeout", "close"]) socket.once(event, () => { socket.destroy(); done(); });
  });
}

const REAL = {
  elevated: processElevated, pids: () => desktopAppPids({ appDir: DESKTOP_DIR }), shells: () => listShellPids(dirname(DESKTOP_DIR)),
  levels: integrityLevels, dropIcons: dropTrayIcons, alive: pidAlive, quit: askToQuit, kill: (pid) => process.kill(pid),
  contact: () => readJsonOrDefault(join(shellProfileDir({}), "instance.json"), null), forget: forgetWindowRun,
};

/** → номера закрытых процессов; пусто — закрывать нечего. Обычный процесс окну с правами приказать не может. */
export async function closeElevatedWindow({ env = process.env, log = () => {}, exitMs = EXIT_MS, deps = {} } = {}) {
  const d = { ...REAL, ...deps };
  if (overridden(env) || !d.elevated()) return []; // с подменёнными путями данных окно обычным не открыть (startRole)
  const pids = d.pids();
  if (!pids.length) return [];
  const { shell, processes } = d.levels(pids);
  // Права у окна выше, чем у Проводника: он и откроет его обычным. Проводник с правами (UAC выключен) — менять нечего.
  const high = pids.filter((pid) => shell > 0 && processes.get(pid) > shell);
  if (!high.length) return [];
  const gone = async () => {
    for (const until = Date.now() + exitMs; high.some(d.alive) && Date.now() < until;) await new Promise((r) => setTimeout(r, POLL_MS));
    return high.filter((pid) => !d.alive(pid));
  };
  const own = new Set(d.shells());
  const contact = d.contact();
  if (contact && own.has(contact.pid) && high.includes(contact.pid)) {
    await d.quit(contact);
    if (high.every((pid) => own.has(pid))) await gone();
  }
  const left = high.filter(d.alive);
  if (left.length) {
    try { d.dropIcons(left); } catch (error) { log("error: tray icon", error.message); } // значок пропадёт, когда по нему проведут мышью
    for (const pid of left) { try { d.kill(pid); } catch { /* уже вышел */ } }
  }
  const closed = await gone();
  d.forget(closed); // закрыто нарочно, а не сбой окна
  return closed;
}
