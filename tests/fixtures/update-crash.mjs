// Обновление или восстановление настоящим кодом, процесс которого убит перед заданным шагом
// (tests/test-update-recover.mjs). Шаг — каждая запись, удаление и переименование внутри папки
// программы и каждая команда git, которая её меняет (до неё и после).
//   node update-crash.mjs apply|recover <папка программы> <номер шага> [правка]
// Перед смертью пишет <папка программы>.killed («recorded» — запись об обновлении уже есть): на Windows убитый процесс не отличить от упавшего.
// Код 0 — дошло до конца: шагов меньше, чем номер. Сторож обновления — только с UPDATE_WATCH=1.
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [mode, root, stopAt, target] = process.argv.slice(2);
let left = Number(stopAt);
function step() {
  if (--left !== 0) return;
  fs.writeFileSync(`${root}.killed`, fs.existsSync(join(root, ".liver-update", "update.json")) ? "recorded" : "");
  process.kill(process.pid, "SIGKILL");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
}
for (const name of ["renameSync", "rmSync", "cpSync", "copyFileSync"]) {
  const real = fs[name];
  fs[name] = (path, ...rest) => {
    if ([path, rest[0]].some((value) => typeof value === "string" && value.startsWith(root))) step();
    return real(path, ...rest);
  };
}
if (!process.env.UPDATE_WATCH) {
  const start = childProcess.spawn;
  childProcess.spawn = (program, args, options) => start(program, args?.includes("--watch") ? ["-e", ""] : args, { ...options, windowsHide: true });
}
syncBuiltinESMExports();

const core = (dir, name) => import(pathToFileURL(join(dir, "console-core", name)).href);
const CODE = join(import.meta.dirname, "..", "..");
const CHANGES = new Set(["merge", "reset", "checkout", "update-ref", "read-tree"]);

/** Настоящий git с шагом до и после команды, которая меняет программу. */
function countingGit(run) {
  return async (args, options) => {
    const changes = CHANGES.has(args[0]);
    if (changes) step();
    const out = await run(args, options);
    if (changes) step();
    return out;
  };
}

if (mode === "apply") {
  const { gitRunner } = await core(CODE, "git-exec.mjs");
  const { applyUpdate } = await core(CODE, "update.mjs");
  await applyUpdate(target, {
    root, git: countingGit(gitRunner(root)), prepareParts: async () => {}, installHost: async () => {}, closeDesktop: async () => {}, desktopInstalled: () => true,
    installLibs: async (_dir, cwd) => {
      fs.mkdirSync(join(cwd, "node_modules"));
      fs.writeFileSync(join(cwd, "node_modules", "version"), fs.readFileSync(join(cwd, "package-lock.json"), "utf8"));
    },
    // Программа запущена, пока обновление ещё идёт (UPDATE_SLOW_MS): его конца надо дождаться.
    selfCheck: async () => { step(); await new Promise((done) => setTimeout(done, Number(process.env.UPDATE_SLOW_MS) || 0)); },
  });
} else {
  const code = join(root, ".liver-update", "code");
  const { gitRunner } = await core(code, "git-exec.mjs");
  const { resumeUpdate } = await core(code, "update-recover.mjs");
  process.exitCode = await resumeUpdate({ root, argv: [], git: countingGit(gitRunner(root)) });
}
