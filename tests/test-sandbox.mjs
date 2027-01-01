// Песочница тестов (tests/helpers/sandbox.mjs): каталоги панели каждого процесса теста —
// временные, созданный тестом настоящий каталог данных — красный тест, и оба шага CI с
// тестами Node грузят её до теста. Проверки — настоящим node с подставным профилем: «настоящий»
// каталог здесь — внутри временного профиля, живые данные машины не задеваются.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { cleanAll, removeTestDir } from "./helpers/cleanup.mjs";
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
  t.after(() => removeTestDir(home));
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
  removeTestDir(join(home, "Desktop"));

  assert.notEqual(run(make(join(home, ".agent-console", "agents")), env).status, 0, "прежний каталог панели с данными — красный");
  removeTestDir(join(home, ".agent-console"));

  const lease = run(make(join(home, ".agent-console", "run")), env);
  assert.equal(lease.status, 0, `только сокеты замков (run) — не данные: ${lease.stderr}`);
  removeTestDir(join(home, ".agent-console"));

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

// Канал отчёта node --test (песочница, пункт 5): текст теста между двумя сообщениями отчёта
// разборщик Node 22 читал как сообщение — «Unable to deserialize cloned data due to invalid or
// unsupported version», файл красный при зелёных проверках (test-codex-inbound.mjs, 29–30.12.2026).
test("процесс файла теста: свой вывод в stdout — в stderr, отчёт node --test — в stdout; потомки не трогаются", (t) => {
  const { home, env: inherited } = fakeProfile(t);
  const { NODE_TEST_CONTEXT: _context, ...env } = inherited; // сам тест идёт под node --test
  const file = join(home, "test-print.mjs");
  writeFileSync(file, 'process.stdout.write(Buffer.from([0xff, 0x0f, 7])); console.log("строка теста"); process.stdout.write("сырой текст\\n");');
  const childEnv = { ...env, NODE_TEST_CONTEXT: "child-v8" };
  const r = spawnSync(process.execPath, ["--import", preload, file], { env: childEnv, windowsHide: true, timeout: 60_000 });
  assert.equal(r.status, 0, String(r.stderr));
  assert.deepEqual([...r.stdout], [0xff, 0x0f, 7], "в stdout — только кусок отчёта");
  assert.match(String(r.stderr), /строка теста[^]*сырой текст/, "текст теста виден — в stderr");
  // Потомок теста унаследовал NODE_TEST_CONTEXT, но он не файл теста: его stdout читает тест.
  assert.equal(run('console.log("потомок")', childEnv).stdout.trim(), "потомок");
  const helper = join(home, "helper.mjs");
  writeFileSync(helper, 'console.log("помощник");');
  assert.equal(spawnSync(process.execPath, ["--import", preload, helper], { env: childEnv, encoding: "utf8", windowsHide: true, timeout: 60_000 }).stdout.trim(), "помощник", "не test-*.mjs — stdout как есть");
  // Вне node --test песочница stdout не трогает.
  assert.equal(spawnSync(process.execPath, ["--import", preload, file], { env, windowsHide: true, timeout: 60_000 }).stdout.length, 3 + Buffer.byteLength("строка теста\nсырой текст\n"));
});

test("файл теста, который много пишет в stdout между проверками, проходит под node --test с песочницей", (t) => {
  const { home, env: inherited } = fakeProfile(t);
  const { NODE_TEST_CONTEXT: _context, ...env } = inherited; // свой запускатель, а не дочерний файл
  const file = join(home, "test-chatty.mjs");
  writeFileSync(file, 'import test from "node:test";\nfor (let i = 0; i < 300; i++) test(`t${i}`, () => { console.log(`[голос] #${i}: ${"расшифровка ".repeat(i % 40)}`); process.stdout.write("сырой\\n"); });\n');
  const r = spawnSync(process.execPath, ["--import", preload, "--test", "--test-reporter=tap", file], { env, encoding: "utf8", windowsHide: true, timeout: 120_000 });
  assert.equal(r.status, 0, `${r.stdout.slice(-2000)}\n${r.stderr.slice(-2000)}`);
  assert.match(r.stdout, /^# pass 300$/m);
  assert.doesNotMatch(r.stdout + r.stderr, /Unable to deserialize/);
});

/** Свой запускатель node --test с песочницей над файлом из source; extra — переменные окружения. */
function runFile(t, source, extra = {}) {
  const { home, env: inherited } = fakeProfile(t);
  const { NODE_TEST_CONTEXT: _context, ...env } = inherited;
  const file = join(home, "test-probe.mjs");
  writeFileSync(file, `import test from "node:test";\n${source}\n`);
  const r = spawnSync(process.execPath, ["--import", preload, "--test", "--test-reporter=tap", file], { env: { ...env, ...extra }, encoding: "utf8", windowsHide: true, timeout: 120_000 });
  return { status: r.status, out: r.stdout + r.stderr };
}

test("проверки прошли, а процесс держит забытый таймер — файл красный и сказано, что держало", (t) => {
  const held = { LIVER_TEST_HELD_MS: "300" };
  const forgotten = runFile(t, 'test("быстрая", () => { setTimeout(() => {}, 2500); });', held);
  assert.notEqual(forgotten.status, 0, forgotten.out);
  assert.match(forgotten.out, /не выходил дольше 0\.3 с\. Держало: [^\n]*Timeout/);
  // Долгая проверка — не забытое: срок идёт от последней законченной, а выход сразу за ней.
  const long = runFile(t, 'test("первая", () => {}); test("долгая", () => new Promise((done) => setTimeout(done, 1500)));', held);
  assert.equal(long.status, 0, long.out);
  // Сервер и setInterval сами не кончаются: процесс завершает песочница, а не внешний предел.
  const server = runFile(t, 'import { createServer } from "node:http"; test("сервер", () => new Promise((done) => createServer().listen(0, "127.0.0.1", done)));', held);
  assert.equal(server.status, 1, server.out);
  assert.match(server.out, /не выходил дольше 0\.3 с\. Держало: [^\n]*TCPServerWrap/);
  const ticking = runFile(t, 'test("опрос", () => { setInterval(() => {}, 50); });', held);
  assert.equal(ticking.status, 1, ticking.out);
  assert.match(ticking.out, /Держало: [^\n]*Timeout/);
  // after() файла закрывает сервер после проверок — держать нечему.
  const closed = runFile(t, 'import { after } from "node:test"; import { createServer } from "node:http"; const s = createServer(); after(() => s.close()); test("сервер", () => new Promise((done) => s.listen(0, "127.0.0.1", done)));', held);
  assert.equal(closed.status, 0, closed.out);
  const released = runFile(t, 'test("таймер не держит", () => { setTimeout(() => {}, 60_000).unref(); });', held);
  assert.equal(released.status, 0, released.out);
});

test("уборка по шагам: сбой одного не отменяет остальные и не теряется", async () => {
  const done = [];
  const fail = (name) => () => { done.push(name); throw new Error(name); };
  await assert.rejects(cleanAll([fail("мост"), async () => { done.push("сервер"); }, () => { done.push("папка"); }]), /^Error: мост$/);
  assert.deepEqual(done.splice(0), ["мост", "сервер", "папка"]);
  await assert.rejects(cleanAll([fail("мост"), fail("папка")]), (error) => error instanceof AggregateError && error.message === "мост\nпапка");
  await cleanAll([() => {}]);
});

test("запрос к настоящему Telegram — отказ сразу и красный файл, даже если код отказ проглотил; токена в тексте нет", (t) => {
  const real = runFile(t, 'test("молча", async () => { await fetch("https://api.telegram.org/bot1:SECRETTOKEN/getChat").catch(() => {}); });');
  assert.notEqual(real.status, 0, real.out);
  assert.match(real.out, /запрос к настоящему Telegram \(getChat\)/);
  assert.doesNotMatch(real.out, /SECRETTOKEN/);
  // Подменённый fetch и свой сервер — как обычно.
  const fake = runFile(t, `import { createServer } from "node:http"; import assert from "node:assert/strict";
    test("петля", async () => {
      const server = createServer((_req, res) => res.end("ok")); await new Promise((done) => server.listen(0, "127.0.0.1", done));
      assert.equal(await (await fetch(\`http://127.0.0.1:\${server.address().port}/api.telegram.org\`)).text(), "ok");
      server.closeAllConnections(); server.close();
    });
    test("подмена", async () => { const before = globalThis.fetch; globalThis.fetch = async () => "своё"; assert.equal(await fetch("https://api.telegram.org/bot1:x/getMe"), "своё"); globalThis.fetch = before; });`);
  assert.equal(fake.status, 0, fake.out);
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
