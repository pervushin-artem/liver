// Программа окна меняет задачи Планировщика заданий (shell/src/platform/tasks.rs) — настоящая программа и настоящий
// Планировщик, только на машине CI: своя папка Liver во временной, свои имена, задачи выключены и удаляются в конце.
// Окна UAC здесь нет: машина CI и так с правами администратора. Решения, когда и что менять, — tests/test-elevation.mjs.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { shellBinary } from "../console-core/platform/desktop.mjs";
import { TASK_FOLDER, applyTasks, encodePlan, parseTask, queryTask, readToken, taskAbsent } from "../console-core/platform/elevation.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { shellProgramIn } from "../console-core/platform/window-shell.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BUILT = process.env.LIVER_TEST_SHELL || shellBinary(join(ROOT, "shell"));
const skip = process.platform !== "win32" ? "задачи Планировщика заданий — только Windows"
  : !existsSync(BUILT) ? "оболочка не собрана (cargo build --release --locked в shell/)"
  : process.env.GITHUB_ACTIONS !== "true" && "меняет Планировщик заданий — только на машине CI";

const home = skip ? null : realpathSync.native(mkdtempSync(join(tmpdir(), "liver задачи ")));
after(() => { if (home) removeTestDir(home); });

/** Копия Liver, где из своего — только программа окна и то, по чему она узнаёт папку. */
function liverCopy(name) {
  const app = join(home, name);
  const dir = join(app, "runtime", "shell", "1.0.0");
  for (const folder of [join(app, "shell"), dir]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(app, "shell", "host.mjs"), "");
  const liver = shellProgramIn(dir, "win32");
  cpSync(BUILT, liver);
  return { app, dir, liver, electron: join(app, "desktop", "node_modules", "electron", "dist", "electron.exe") };
}

test("окно UAC назовёт программу «Liver»: имя файла, описание и название в ресурсах", { skip }, () => {
  const { liver } = liverCopy("names");
  assert.equal(basename(liver), "Liver.exe");
  if (process.env.LIVER_TEST_SHELL) assert.equal(basename(BUILT), "Liver.exe", "и в архиве");
  const info = JSON.parse(execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command",
    "(Get-Item -LiteralPath $env:LIVER_FILE).VersionInfo | Select-Object FileDescription,ProductName,OriginalFilename | ConvertTo-Json -Compress"],
  { encoding: "utf8", windowsHide: true, env: { ...windowsPowerShellEnv(), LIVER_FILE: liver } }));
  assert.deepEqual(info, { FileDescription: "Liver", ProductName: "Liver", OriginalFilename: "Liver.exe" });
});

test("библиотеки рядом с программой не берутся: с правами администратора она грузит только системные", { skip }, () => {
  const { dir, liver } = liverCopy("libraries");
  const names = new Set(readFileSync(liver).toString("latin1").match(/\b[\w-]{2,40}\.dll\b/gi).map((name) => name.toLowerCase()));
  assert.ok(names.size > 5, [...names].join(", "));
  for (const name of names) writeFileSync(join(dir, name), "not a library");
  const answer = spawnSync(liver, ["--tasks", "00"], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  assert.equal(answer.status, 2, answer.stderr);
  assert.match(answer.stderr, /tasks: plan/);
});

test("чужой манифест и папка перенаправления рядом с программой ничего не подменяют", { skip }, () => {
  const { dir, liver } = liverCopy("redirect");
  const names = new Set(readFileSync(liver).toString("latin1").match(/\b[\w-]{2,40}\.dll\b/gi).map((name) => name.toLowerCase()));
  const folder = join(dir, "Liver.exe.local");
  mkdirSync(folder);
  for (const place of [dir, folder]) for (const name of names) writeFileSync(join(place, name), "not a library");
  writeFileSync(join(dir, "Liver.exe.manifest"), `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
${[...names].map((name) => `  <file name="${name}"/>`).join("\n")}
</assembly>`);
  const answer = spawnSync(liver, ["--tasks", "00"], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  assert.equal(answer.status, 2, `${answer.error ?? ""} ${answer.stderr}`);
});

test("настоящие задачи: создать, заменить, прочитать, удалить; чужую программу и чужую папку не пускает", { skip }, async () => {
  const { liver, electron } = liverCopy("tasks");
  const token = readToken();
  assert.ok(token, "маркер процесса прочитан");
  const name = `${TASK_FOLDER}LiverTest-${process.pid}-${Date.now()}`;
  const task = { name, sid: token.sid, program: electron, highest: false, logon: false, enabled: false, description: "Liver: проверка <&> \"x\" (удаляет сам тест)" };
  // Ответ программы — в журнал теста: код выхода причины не говорит.
  const ask = async (program, args, options) => {
    const answer = spawnSync(program, args, { ...options, windowsHide: true, stdio: "pipe", encoding: "utf8" });
    if (answer.stderr) console.log(answer.stderr.trim());
    return answer;
  };
  const as = (fields, options = {}) => applyTasks({ create: [{ ...task, ...fields }] }, { liver, ask, ...options });
  try {
    for (const program of [join(process.env.SystemRoot, "System32", "cmd.exe"), join(dirname(electron), "..\\..\\..\\..\\..\\x.exe")]) {
      const { ok, reason, detail } = await as({ program });
      assert.deepEqual([ok, reason], [false, "plan"], program);
      assert.match(detail, /is not in/, program);
    }
    assert.equal((await as({ name: "\\Other\\x" })).ok, false);
    assert.equal(queryTask(name), null);
    for (const [fields, options] of [[{}, {}], [{ logon: true }, {}], ...(token.elevated ? [[{ highest: true }, {}], [{ highest: false }, { needsAdmin: true }]] : [])]) {
      const made = await as(fields, options);
      assert.equal(made.ok, true, JSON.stringify(made));
      assert.equal(taskAbsent(name), false);
      assert.deepEqual(queryTask(name), { highest: fields.highest ?? false, enabled: false, viaTask: true, userId: token.sid });
    }
  } finally {
    const removed = await applyTasks({ remove: [name, `${name}-none`] }, { liver });
    assert.equal(removed.ok, true, "задача удалена; которой нет — не ошибка");
  }
  assert.equal(queryTask(name), null);
  assert.deepEqual([name, "\\LiverNone\\x"].map((gone) => taskAbsent(gone)), [true, true]);
  assert.equal(parseTask(""), null);
  const silent = spawnSync(liver, ["--tasks", encodePlan({ create: [] })], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  assert.match(silent.stderr, /missing field `remove`/);
});
