// Сторож движка: node guard.mjs <программа> [аргументы…] — родитель llama-server, сам — ребёнок
// демона с каналом IPC. Зачем: демон могут снять жёстко (taskkill /F, OOM, SIGKILL), и тогда
// llama-server остался бы сиротой с гигабайтами видеопамяти. Канал IPC закрывает система при
// смерти демона любым способом — сторож получает disconnect и снимает движок. На Windows то же
// делает и сама система: сторож и движок — в одном задании, которое кончается вместе с обёрткой
// сторожа (platform/process-tree.mjs, bound).
//
// Сторож понижает приоритет себе и движку (машина владельца важнее модели), номер движка
// сообщает демону (на случай, если снимут самого сторожа), а вывод движка идёт демону
// напрямую — через унаследованные stdout и stderr.

import { spawn } from "node:child_process";
import { constants, setPriority } from "node:os";

import { killBeforeExit } from "../platform/process-tree.mjs";
import "../platform/exec-search.mjs"; // не искать программы в текущей папке

const [command, ...args] = process.argv.slice(2);
const lower = (pid) => { try { setPriority(pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* нет прав — не страшно */ } };
lower(0);

if (!command || !process.send) process.exit(2);
const child = spawn(command, args, { cwd: process.cwd(), stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
let stopping = false;
// Код выхода говорит, почему сторож ушёл (журнал демона): 0 — демон отключился,
// 4 — канала не было с самого начала, 5 — не передали номер движка, 128+N — сигнал.
const SIGNAL_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
const stop = (code = 0) => {
  if (stopping) return;
  stopping = true;
  killBeforeExit(child);
  process.exit(code);
};
child.once("spawn", () => {
  lower(child.pid);
  try { process.send({ pid: child.pid }); } catch { stop(5); }
});
child.once("error", (error) => {
  try { process.send({ error: String(error.code ?? "spawn") }); } catch { /* демона нет */ }
  process.exit(127);
});
child.once("exit", (code, signal) => { if (!stopping) process.exit(code ?? (signal ? 128 : 1)); });
process.on("disconnect", () => stop(0));
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => stop(SIGNAL_CODES[signal]));
if (!process.connected) stop(4);
