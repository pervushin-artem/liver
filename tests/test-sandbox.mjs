// Песочница тестов (tests/helpers/sandbox.mjs): каталоги панели каждого процесса теста —
// временные, созданный тестом настоящий каталог данных — красный тест, и оба шага CI с
// тестами Node грузят её до теста. Проверки — настоящим node с подставным профилем: «настоящий»
// каталог здесь — внутри временного профиля, живые данные машины не задеваются.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import { SANDBOX_ENV, SANDBOX_PATHS, createdRoots, realDataRoots } from "./helpers/sandbox.mjs";
import { SANDBOX } from "../tools/portable-tests.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const preload = pathToFileURL(join(root, "tests", "helpers", "sandbox.mjs")).href;

/** Временный профиль: USERPROFILE, HOME и XDG — внутри него, переменных агента нет. */
function fakeProfile(t) {
  const home = mkdtempSync(join(tmpdir(), "liver-sandbox-profile-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(AGENT_|TELEGRAM_|LIVER_TEST_SANDBOX$)/i.test(name)));
  return { home, env: { ...env, USERPROFILE: home, HOME: home, XDG_CONFIG_HOME: join(home, ".config") } };
}

/** node --import песочницы -e script в окружении env. */
function run(script, env) {
  return spawnSync(process.execPath, ["--import", preload, "--input-type=module", "-e", script], { env, encoding: "utf8", windowsHide: true, timeout: 60_000 });
}

test("каждый путь панели — внутри своей песочницы процесса; песочница убирается на выходе", (t) => {
  const { env } = fakeProfile(t);
  env.AGENT_CONSOLE_HOME = join(tmpdir(), "inherited-live-panel"); // унаследованное значение не остаётся
  const r = run(`console.log(JSON.stringify(Object.fromEntries(${JSON.stringify([SANDBOX_ENV, ...Object.keys(SANDBOX_PATHS)])}.map((n) => [n, process.env[n]]))))`, env);
  assert.equal(r.status, 0, r.stderr);
  const seen = JSON.parse(r.stdout);
  const box = seen[SANDBOX_ENV];
  assert.ok(box && resolve(box).startsWith(resolve(tmpdir())), `песочница во временной папке: ${box}`);
  for (const name of Object.keys(SANDBOX_PATHS)) assert.ok(resolve(seen[name]).startsWith(resolve(box)), `${name} = ${seen[name]}`);
  assert.equal(existsSync(box), false, "песочница убрана");
  // Два процесса — две разные песочницы: следы одного теста не видны следующему.
  assert.notEqual(JSON.parse(run(`console.log(JSON.stringify(process.env.${SANDBOX_ENV}))`, env).stdout), box);
});

test("тест, создавший настоящий каталог данных, — красный (негатив-контроль на подставном профиле)", async (t) => {
  const { home, env } = fakeProfile(t);
  const roots = await realDataRoots(env);
  assert.ok(roots.includes(resolve(home, "Desktop", "Liver", "data")), "папка Liver на рабочем столе — среди настоящих");
  assert.ok(roots.includes(resolve(home, ".agent-console")), "прежний каталог панели — среди настоящих");
  const make = (dir) => `import { mkdirSync } from "node:fs"; mkdirSync(${JSON.stringify(dir)}, { recursive: true });`;

  const bad = run(make(join(home, "Desktop", "Liver", "data", "panel")), env);
  assert.notEqual(bad.status, 0, "создал папку данных Liver — красный");
  assert.match(bad.stderr, /\[sandbox\]/);
  rmSync(join(home, "Desktop"), { recursive: true, force: true });

  assert.notEqual(run(make(join(home, ".agent-console", "agents")), env).status, 0, "прежний каталог панели с данными — красный");
  rmSync(join(home, ".agent-console"), { recursive: true, force: true });

  const lease = run(make(join(home, ".agent-console", "run")), env);
  assert.equal(lease.status, 0, `только сокеты замков (run) — не данные: ${lease.stderr}`);
  rmSync(join(home, ".agent-console"), { recursive: true, force: true });

  const sandboxed = run('import { mkdirSync } from "node:fs"; mkdirSync(process.env.AGENT_CONSOLE_HOME, { recursive: true });', env);
  assert.equal(sandboxed.status, 0, `запись в песочницу — зелёный: ${sandboxed.stderr}`);
});

test("каталог, который был до теста, не сверяется: в нём пишет работающая панель", (t) => {
  const { home } = fakeProfile(t);
  const live = join(home, "live");
  mkdirSync(live);
  const missing = [join(home, "absent")];
  assert.deepEqual(createdRoots(missing), []);
  mkdirSync(join(home, "absent"));
  assert.deepEqual(createdRoots(missing), [join(home, "absent")]);
  assert.deepEqual(createdRoots([live].filter((d) => !existsSync(d))), [], "существовавший не попадает в снимок");
});

/** Строки workflow, которые запускают тесты Node (node … --test). */
const nodeTestRuns = (workflow) => workflow.split(/\r?\n/).filter((line) => /\bnode\b[^\n]*\s--test\b/.test(line));
const loads = (line) => /\bnode\s+--import\s+\.\/tests\/helpers\/sandbox\.mjs\s+--test\b/.test(line);

test("каждый прогон тестов Node в CI грузит песочницу до теста", () => {
  const dir = join(root, ".github", "workflows");
  const runs = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).flatMap((f) => nodeTestRuns(readFileSync(join(dir, f), "utf8")).map((line) => `${f}: ${line.trim()}`));
  assert.ok(runs.length >= 2, `прогоны найдены: ${runs.length}`);
  assert.deepEqual(runs.filter((r) => !loads(r)), [], "node --test в CI — с --import ./tests/helpers/sandbox.mjs");
  assert.equal(SANDBOX, "./tests/helpers/sandbox.mjs", "Linux и macOS (tools/portable-tests.mjs)");
  assert.match(readFileSync(join(root, "tools", "portable-tests.mjs"), "utf8"), /spawn\(process\.execPath, \["--import", SANDBOX, "--test"/, "запуск файла теста — с песочницей");
  assert.deepEqual(nodeTestRuns("        run: node --test tests/*.mjs\n        run: echo x\n").filter((r) => !loads(r)).length, 1, "негатив-контроль");
});
