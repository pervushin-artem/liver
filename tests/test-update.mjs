// Обновление панели (console-core/update.mjs) настоящим git на временных репозиториях:
// «GitHub» — голый репозиторий с метками v1.0.0 и v1.1.0, «установка» — его клон.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { applyUpdate, checkForUpdate, compareVersions, currentVersion, defaultInstallHost, defaultPrepareParts } from "../console-core/update.mjs";

const git = (cwd, ...args) => execFileSync("git", args, { windowsHide: true, cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ac-update-"));
  const work = join(root, "work");
  mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  git(work, "config", "user.email", "test@example.com");
  git(work, "config", "user.name", "t");
  writeFileSync(join(work, "VERSION"), "1.0.0\n");
  writeFileSync(join(work, "code.txt"), "one\n");
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "1.0");
  git(work, "tag", "-a", "v1.0.0", "-m", "Liver 1.0");
  const remote = join(root, "remote.git");
  git(root, "clone", "-q", "--bare", work, remote);
  const install = join(root, "install");
  git(root, "clone", "-q", remote, install);
  const release = (version, notes) => {
    writeFileSync(join(work, "VERSION"), `${version}\n`);
    writeFileSync(join(work, "code.txt"), `${version}\n`);
    git(work, "commit", "-q", "-am", version);
    git(work, "tag", "-a", `v${version}`, "-m", notes);
    git(work, "push", "-q", remote, "main", "--tags");
  };
  const home = join(root, "home");
  mkdirSync(home);
  writeFileSync(join(home, "config.json"), "{\"agents\":[]}\n");
  return { root, install, release, env: { AGENT_CONSOLE_HOME: home }, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("версии сравниваются по числам, а не строкой", () => {
  assert.equal(compareVersions("1.10.0", "1.9.9"), 1);
  assert.equal(compareVersions("v1.0.0", "1.0.0"), 0);
  assert.equal(compareVersions("1.0.0", "1.0.1"), -1);
});

test("нет новой версии — кнопки нет; вышла 1.1 — видна с описанием", async () => {
  const f = fixture();
  try {
    let info = await checkForUpdate({ root: f.install });
    assert.equal(info.supported, true);
    assert.equal(info.current, "1.0.0");
    assert.equal(info.available, false);
    f.release("1.1.0", "Кнопка обновления\n- перевод на английский");
    info = await checkForUpdate({ root: f.install });
    assert.equal(info.available, true);
    assert.equal(info.latest, "1.1.0");
    assert.equal(info.tag, "v1.1.0");
    assert.match(info.notes, /Кнопка обновления/);
  } finally { f.cleanup(); }
});

test("обновление: код на новой версии, данные на месте, копия настроек сделана", async () => {
  const f = fixture();
  try {
    f.release("1.1.0", "1.1");
    await checkForUpdate({ root: f.install });
    const result = await applyUpdate("v1.1.0", { env: f.env, root: f.install, selfCheck: async () => {}, installDeps: async () => {} });
    assert.deepEqual([result.from, result.to], ["1.0.0", "1.1.0"]);
    assert.equal(currentVersion(f.install), "1.1.0");
    assert.equal(readFileSync(join(f.install, "code.txt"), "utf8").trim(), "1.1.0");
    assert.equal(git(f.install, "symbolic-ref", "--short", "HEAD"), "main", "ветка осталась, просто сдвинулась вперёд");
    assert.ok(existsSync(join(result.backup, "config.json")), "копия настроек перед обновлением");
    assert.equal(readFileSync(join(f.env.AGENT_CONSOLE_HOME, "config.json"), "utf8"), "{\"agents\":[]}\n", "сами настройки не тронуты");
    assert.equal((await checkForUpdate({ root: f.install, fetch: false })).available, false);
  } finally { f.cleanup(); }
});

test("самопроверка не прошла — откат на прежнюю версию, ничего не потеряно", async () => {
  const f = fixture();
  try {
    f.release("1.1.0", "1.1");
    await checkForUpdate({ root: f.install });
    const before = git(f.install, "rev-parse", "HEAD");
    await assert.rejects(applyUpdate("v1.1.0", { env: f.env, root: f.install, selfCheck: async () => { throw new Error("boom"); }, installDeps: async () => {} }),
      (e) => e.key === "update.rolled_back");
    assert.equal(currentVersion(f.install), "1.0.0");
    assert.equal(git(f.install, "rev-parse", "HEAD"), before);
    assert.equal(git(f.install, "symbolic-ref", "--short", "HEAD"), "main");
  } finally { f.cleanup(); }
});

/** Установка с библиотеками моста: package-lock меняется в 1.1.0, «npm ci» пишет версию по нему. */
function withDeps(f) {
  const lock = join(f.root, "work", "codex-bridge", "package-lock.json");
  mkdirSync(join(f.root, "work", "codex-bridge"));
  writeFileSync(join(f.root, "work", ".gitignore"), "node_modules\n");
  writeFileSync(lock, "старые\n");
  git(join(f.root, "work"), "add", ".");
  git(join(f.root, "work"), "commit", "-q", "-m", "deps");
  git(join(f.root, "work"), "push", "-q", join(f.root, "remote.git"), "main");
  git(f.install, "pull", "-q");
  const installed = join(f.install, "codex-bridge", "node_modules", "version");
  const installDeps = async () => writeFileSync(installed, readFileSync(join(f.install, "codex-bridge", "package-lock.json"), "utf8"));
  mkdirSync(join(f.install, "codex-bridge", "node_modules"));
  writeFileSync(installed, "старые\n");
  writeFileSync(lock, "новые\n");
  return { installDeps, libraries: () => readFileSync(installed, "utf8").trim() };
}
const boom = async () => { throw new Error("boom"); };
/** Настоящий git, в котором можно сломать отдельные команды. */
const brokenGit = (f, intercept) => async (args) => {
  await intercept(args);
  return (await promisify(execFile)("git", args, { windowsHide: true, cwd: f.install })).stdout.trim();
};

test("откат возвращает и библиотеки Codex — и после самопроверки, и после сорванного npm ci", async () => {
  for (const stage of ["selfCheck", "installDeps"]) {
    const f = fixture();
    try {
      const deps = withDeps(f);
      f.release("1.1.0", "1.1");
      await checkForUpdate({ root: f.install });
      let calls = 0;
      const installDeps = async () => {
        calls++;
        await deps.installDeps();
        if (stage === "installDeps" && calls === 1) throw new Error("оборвался");
      };
      const selfCheck = async () => { assert.equal(deps.libraries(), "новые"); throw new Error("boom"); };
      await assert.rejects(applyUpdate("v1.1.0", { env: f.env, root: f.install, selfCheck, installDeps }), (e) => e.key === "update.rolled_back");
      assert.deepEqual([currentVersion(f.install), deps.libraries(), calls], ["1.0.0", "старые", 2], stage);
    } finally { f.cleanup(); }
  }
});

test("библиотеки после отката не восстановились — об этом сказано прямо", async () => {
  const f = fixture();
  try {
    withDeps(f);
    f.release("1.1.0", "1.1");
    await checkForUpdate({ root: f.install });
    await assert.rejects(applyUpdate("v1.1.0", { env: f.env, root: f.install, selfCheck: boom, installDeps: boom }), (e) => e.key === "update.rollback_deps_failed");
    assert.equal(currentVersion(f.install), "1.0.0");
  } finally { f.cleanup(); }
});

test("откат не удался или ничего не вернул — это не «вернулись», и команда для восстановления верна", async () => {
  for (const detached of [false, true]) {
    for (const mode of ["ошибка", "молча ничего"]) {
      const f = fixture();
      try {
        if (detached) git(f.install, "checkout", "-q", "--detach");
        f.release("1.1.0", "1.1");
        await checkForUpdate({ root: f.install });
        const before = git(f.install, "rev-parse", "HEAD");
        const isRollback = (args) => args.includes("--hard") || args.includes("--force");
        const real = brokenGit(f, (args) => { if (mode === "ошибка" && isRollback(args)) throw new Error("файл занят"); });
        const fake = async (args) => (mode === "молча ничего" && isRollback(args) ? "" : real(args));
        let failure;
        await assert.rejects(applyUpdate("v1.1.0", { env: f.env, root: f.install, git: fake, selfCheck: boom }), (e) => { failure = e; return e.key === "update.rollback_failed"; });
        const { command } = failure.params ?? failure.values ?? {};
        assert.ok(command?.includes(before), JSON.stringify(failure));
        git(f.install, ...command.split(" ").slice(1));
        assert.deepEqual([currentVersion(f.install), git(f.install, "rev-parse", "HEAD")], ["1.0.0", before]);
      } finally { f.cleanup(); }
    }
  }
});

test("переход оборвался на середине — файлы новой версии не остаются", async () => {
  for (const detached of [false, true]) {
    const f = fixture();
    try {
      if (detached) git(f.install, "checkout", "-q", "--detach");
      f.release("1.1.0", "1.1");
      await checkForUpdate({ root: f.install });
      const broken = brokenGit(f, (args) => {
        if (!args.includes("v1.1.0") || !["merge", "checkout"].includes(args[0])) return;
        writeFileSync(join(f.install, "code.txt"), "1.1.0\n"); // успело записаться
        throw new Error("файл занят");
      });
      await assert.rejects(applyUpdate("v1.1.0", { env: f.env, root: f.install, git: broken, selfCheck: async () => {} }), (e) => e.key === "update.checkout_failed");
      assert.equal(readFileSync(join(f.install, "code.txt"), "utf8").trim(), "one");
      assert.equal(git(f.install, "status", "--porcelain"), "");
    } finally { f.cleanup(); }
  }
});

test("несохранённые правки кода — отказ до каких-либо изменений", async () => {
  const f = fixture();
  try {
    f.release("1.1.0", "1.1");
    await checkForUpdate({ root: f.install });
    writeFileSync(join(f.install, "code.txt"), "local edit\n");
    await assert.rejects(applyUpdate("v1.1.0", { env: f.env, root: f.install, selfCheck: async () => {} }), (e) => e.key === "update.dirty");
    assert.equal(readFileSync(join(f.install, "code.txt"), "utf8"), "local edit\n", "правка владельца цела");
    assert.equal(existsSync(join(f.env.AGENT_CONSOLE_HOME, "backups")), false, "до отказа ничего не делалось");
  } finally { f.cleanup(); }
});

test("старая или несуществующая версия и установка не из git — понятный отказ", async () => {
  const f = fixture();
  try {
    await assert.rejects(applyUpdate("v1.0.0", { env: f.env, root: f.install }), (e) => e.key === "update.not_newer");
    await assert.rejects(applyUpdate("v9.0.0", { env: f.env, root: f.install }), (e) => e.key === "update.no_tag");
    await assert.rejects(applyUpdate("main; rm", { env: f.env, root: f.install }), (e) => e.key === "update.bad_tag");
    const plain = join(f.root, "zip-install");
    mkdirSync(plain);
    writeFileSync(join(plain, "VERSION"), "1.0.0\n");
    assert.equal((await checkForUpdate({ root: plain })).supported, false);
    await assert.rejects(applyUpdate("v1.1.0", { env: f.env, root: plain }), (e) => e.key === "update.not_git");
    assert.deepEqual(readdirSync(plain), ["VERSION"]);
  } finally { f.cleanup(); }
});

test("в репозитории есть VERSION с версией", () => {
  assert.match(currentVersion(), /^\d+\.\d+\.\d+$/);
});

test("выпуск: последняя метка репозитория не новее VERSION (иначе вечное «доступно обновление»)", async () => {
  const info = await checkForUpdate({ fetch: false });
  if (!info.supported) return;
  assert.equal(info.available, false, `метка ${info.tag} новее VERSION ${info.current} — поднимите VERSION`);
});

test("свои правки кода в коммитах (форк) — кнопка их не перетирает, а говорит слить вручную", async () => {
  const f = fixture();
  try {
    f.release("1.1.0", "1.1");
    git(f.install, "config", "user.email", "test@example.com");
    git(f.install, "config", "user.name", "t");
    writeFileSync(join(f.install, "mine.txt"), "my feature\n");
    git(f.install, "add", "mine.txt");
    git(f.install, "commit", "-q", "-m", "my feature");
    const before = git(f.install, "rev-parse", "HEAD");
    await checkForUpdate({ root: f.install });
    await assert.rejects(applyUpdate("v1.1.0", { env: f.env, root: f.install, selfCheck: async () => {} }), (e) => e.key === "update.diverged");
    assert.equal(git(f.install, "rev-parse", "HEAD"), before, "свой коммит на месте");
    assert.ok(existsSync(join(f.install, "mine.txt")));
  } finally { f.cleanup(); }
});

/** Программа Liver в установке: desktop/package.json и package-lock, который меняется в 1.1.0 (или нет). */
function withDesktop(f, { lockChanges }) {
  const dir = join(f.root, "work", "desktop");
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), "{}\n");
  writeFileSync(join(dir, "package-lock.json"), "electron 1\n");
  git(join(f.root, "work"), "add", ".");
  git(join(f.root, "work"), "commit", "-q", "-m", "desktop");
  git(join(f.root, "work"), "push", "-q", join(f.root, "remote.git"), "main");
  git(f.install, "pull", "-q");
  if (lockChanges) writeFileSync(join(dir, "package-lock.json"), "electron 2\n");
}

test("программа Liver: Electron ставится заново, если поменялся её package-lock или его ещё нет", async () => {
  for (const [lockChanges, installed, expected] of [[true, true, 1], [false, true, 0], [false, false, 1]]) {
    const f = fixture();
    try {
      withDesktop(f, { lockChanges });
      f.release("1.1.0", "1.1");
      await checkForUpdate({ root: f.install });
      const locks = [];
      const installDesktop = async () => locks.push(readFileSync(join(f.install, "desktop", "package-lock.json"), "utf8").trim());
      await applyUpdate("v1.1.0", { env: f.env, root: f.install, selfCheck: async () => {}, installDeps: async () => {}, installDesktop, desktopInstalled: () => installed });
      assert.equal(locks.length, expected, JSON.stringify({ lockChanges, installed }));
      if (expected) assert.deepEqual(locks, [lockChanges ? "electron 2" : "electron 1"], "ставится по новому package-lock");
    } finally { f.cleanup(); }
  }
});

test("откат возвращает и Electron прежней версии; не стоял — не ставится и при откате", async () => {
  for (const installed of [true, false]) {
    const f = fixture();
    try {
      withDesktop(f, { lockChanges: true });
      f.release("1.1.0", "1.1");
      await checkForUpdate({ root: f.install });
      const locks = [];
      const installDesktop = async () => locks.push(readFileSync(join(f.install, "desktop", "package-lock.json"), "utf8").trim());
      await assert.rejects(applyUpdate("v1.1.0", { env: f.env, root: f.install, selfCheck: boom, installDeps: async () => {}, installDesktop, desktopInstalled: () => installed }), (e) => e.key === "update.rolled_back");
      assert.deepEqual(locks, installed ? ["electron 2", "electron 1"] : ["electron 2"]);
    } finally { f.cleanup(); }
  }
});

// Владелец, 16.12.2026: исправления (1.0.1, 1.0.2…) ставятся сами, новая версия (1.1.0) —
// полосой и кнопкой. Проверка отдаёт обе.
test("исправления своей версии — patchTag со всеми «что исправлено»; новая X.Y — release", async () => {
  const f = fixture();
  try {
    f.release("1.0.1", "Исправлено: видео");
    f.release("1.0.2", "Исправлено: голос");
    let info = await checkForUpdate({ root: f.install });
    assert.equal(info.kind, "patch");
    assert.equal(info.patchTag, "v1.0.2");
    assert.match(info.patchNotes, /1\.0002\nИсправлено: голос\n\n1\.0001\nИсправлено: видео/, "номера — как их видит человек");
    assert.equal(info.notes, info.patchNotes);
    f.release("1.1.0", "Новая версия");
    info = await checkForUpdate({ root: f.install });
    assert.equal(info.kind, "release");
    assert.equal(info.tag, "v1.1.0");
    assert.equal(info.patchTag, "v1.0.2", "исправление своей версии ставится и при вышедшей новой");
    assert.equal(info.notes, "Новая версия");
    await applyUpdate("v1.0.2", { env: f.env, root: f.install, selfCheck: async () => {}, installDeps: async () => {} });
    info = await checkForUpdate({ root: f.install, fetch: false });
    assert.equal(info.patchTag, null, "на 1.0.2 исправлений 1.0 больше нет");
    assert.equal(info.kind, "release");
  } finally { f.cleanup(); }
});

// Номера x.yyyy (владелец, 27.12.2026): с прежней 1.3.0 первый выпуск 1.3001 и следующие —
// мелкие обновления (по настройке автообновления сами); смена старшего номера — новая версия.
test("номера x.yyyy: с 1.3.0 выпуски 1.3001, 1.3002 — мелкие обновления; 2.0000 — новая версия", async () => {
  const f = fixture();
  try {
    f.release("1.2.1", "Исправлено: старое");
    f.release("1.3.0", "Версия 1.3");
    await checkForUpdate({ root: f.install });
    await applyUpdate("v1.3.0", { env: f.env, root: f.install, selfCheck: async () => {}, installDeps: async () => {} });
    f.release("1.3001.0", "Голос быстрее");
    let info = await checkForUpdate({ root: f.install });
    assert.deepEqual([info.current, info.latest, info.tag, info.kind, info.patchTag], ["1.3.0", "1.3001.0", "v1.3001.0", "patch", "v1.3001.0"]);
    assert.equal(info.patchNotes, "1.3001\nГолос быстрее");
    f.release("1.3002.0", "Меньше окон");
    info = await checkForUpdate({ root: f.install });
    assert.deepEqual([info.tag, info.kind, info.patchTag], ["v1.3002.0", "patch", "v1.3002.0"]);
    assert.equal(info.patchNotes, "1.3002\nМеньше окон\n\n1.3001\nГолос быстрее", "что нового — со всех с установленной");
    await applyUpdate("v1.3001.0", { env: f.env, root: f.install, selfCheck: async () => {}, installDeps: async () => {} });
    assert.equal(currentVersion(f.install), "1.3001.0");
    f.release("2.0.0", "Вторая версия");
    info = await checkForUpdate({ root: f.install });
    assert.deepEqual([info.tag, info.kind, info.patchTag], ["v2.0.0", "release", "v1.3002.0"], "смена старшего номера — кнопкой, мелкое — своё");
    assert.equal(info.notes, "Вторая версия");
    await assert.rejects(applyUpdate("v1.3.0", { env: f.env, root: f.install, selfCheck: async () => {} }), (e) => e.key === "update.not_newer" && e.params.tag === "1.3000" && e.params.current === "1.3001");
  } finally { f.cleanup(); }
});

// «Обновлено» значит обновлено всё (владелец, 27.12.2026): части новой версии (распознавание
// голоса) ставятся до перехода; не встали — версия не меняется вовсе.
test("обновление: части новой версии — до перехода; не встали — остаёмся на прежней", async () => {
  const f = fixture();
  try {
    f.release("1.1.0", "1.1");
    await checkForUpdate({ root: f.install });
    const order = [];
    const realGit = (args) => new Promise((ok, fail) => execFile("git", args, { windowsHide: true, cwd: f.install }, (e, out) => (e ? fail(e) : ok(String(out).trim()))));
    const tracking = async (args) => { if (args[0] === "merge" || args[0] === "checkout") order.push("checkout"); return realGit(args); };
    await assert.rejects(applyUpdate("v1.1.0", { env: f.env, root: f.install, git: tracking, selfCheck: async () => {}, installDeps: async () => {}, prepareParts: async (tag) => { order.push(`parts ${tag}`); throw new Error("нет сети"); } }),
      (e) => e.key === "update.parts_failed" && /нет сети/.test(e.params.error));
    assert.deepEqual(order, ["parts v1.1.0"], "до перехода не дошло");
    assert.equal(currentVersion(f.install), "1.0.0");
    order.length = 0;
    await applyUpdate("v1.1.0", { env: f.env, root: f.install, git: tracking, selfCheck: async () => {}, installDeps: async () => {}, prepareParts: async (tag) => { order.push(`parts ${tag}`); } });
    assert.deepEqual(order, ["parts v1.1.0", "checkout"]);
    assert.equal(currentVersion(f.install), "1.1.0");
  } finally { f.cleanup(); }
});

test("части версии: таблица голоса берётся из самой версии; нет её — ничего не ставится", async () => {
  const table = { version: "9.9.9", engine: { base: [], targets: {} }, model: {} };
  const seen = [];
  const git = async (args) => { seen.push(args.join(" ")); if (args[1] === "v2.0.0:console-core/voice-parts.json") return JSON.stringify(table); throw new Error("нет"); };
  const ensure = async ({ parts }) => ({ got: parts.version });
  assert.deepEqual(await defaultPrepareParts("v2.0.0", { git, ensure }), { got: "9.9.9" });
  assert.deepEqual(seen, ["show v2.0.0:tools/package-parts.json", "show v2.0.0:console-core/voice-parts.json"]);
  assert.deepEqual(await defaultPrepareParts("v1.0.0", { git, ensure }), { skipped: "no-table" });
});

test("обновление: библиотеки консолей (Windows) новой версии ставятся сразу, до самопроверки", async () => {
  const f = fixture();
  try {
    f.release("1.1.0", "1.1");
    await checkForUpdate({ root: f.install });
    const order = [];
    await applyUpdate("v1.1.0", { env: f.env, root: f.install, installDeps: async () => {}, prepareParts: async () => {}, installHost: async () => { order.push("host"); }, selfCheck: async () => { order.push("check"); } });
    assert.deepEqual(order, ["host", "check"]);
  } finally { f.cleanup(); }
  const root = mkdtempSync(join(tmpdir(), "ac-update-host-"));
  try {
    mkdirSync(join(root, "console-host"));
    assert.deepEqual(await defaultInstallHost(root, { platform: "linux" }), { skipped: true }, "не Windows — нечего");
    assert.deepEqual(await defaultInstallHost(root, { platform: "win32" }), { skipped: true }, "нет package-lock — нечего");
    writeFileSync(join(root, "console-host", "package-lock.json"), "{}");
    const seen = [];
    const load = async (url) => { seen.push(url); return { installRuntime: async ({ hostDir }) => ({ hostDir }) }; };
    assert.deepEqual(await defaultInstallHost(root, { platform: "win32", load }), { hostDir: join(root, "console-host") });
    assert.match(seen[0], /console-host\/runtime\.mjs$/, "модуль — из новой версии");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("части версии: держит обновление только «не скачалось»; сборка не запустилась, мало места — не держат", async () => {
  const git = async () => JSON.stringify({ format: 1, engine: { targets: {} }, model: {} });
  const failWith = (key) => async () => { throw Object.assign(new Error(key), { key, params: { error: "x", need: 1, free: 0 } }); };
  await assert.rejects(defaultPrepareParts("v2.0.0", { git, ensure: failWith("voice.error.download_failed") }), (e) => e.key === "voice.error.download_failed");
  for (const key of ["voice.error.probe_failed", "voice.error.no_space", "voice.error.broken_archive"]) {
    assert.deepEqual(await defaultPrepareParts("v2.0.0", { git, ensure: failWith(key) }), { skipped: key }, key);
  }
  // Причина в тексте обновления — словами панели, не ключом.
  const f = fixture();
  try {
    f.release("1.1.0", "1.1");
    await checkForUpdate({ root: f.install });
    writeFileSync(join(f.env.AGENT_CONSOLE_HOME, "settings.json"), JSON.stringify({ language: "ru" }));
    await assert.rejects(applyUpdate("v1.1.0", { env: f.env, root: f.install, prepareParts: failWith("voice.error.download_failed") }),
      (e) => e.key === "update.parts_failed" && /не удалось скачать/.test(e.params.error) && !/voice\.error/.test(e.params.error));
  } finally { f.cleanup(); }
});

test("части версии: ffmpeg из таблицы установщика версии; не скачался — держит обновление", async () => {
  const pkg = { ffmpeg: { base: "https://x/", "linux-x64": ["f.tar.xz", "a".repeat(64)] } };
  const git = async (args) => {
    if (args[1] === "v2.0.0:tools/package-parts.json") return JSON.stringify(pkg);
    throw new Error("нет");
  };
  const got = [];
  await defaultPrepareParts("v2.0.0", { git, ensure: async () => ({}), ensureFfmpeg: async ({ parts }) => { got.push(parts); return { installed: "x" }; } });
  assert.deepEqual(got, [pkg], "таблица — из самой версии");
  const offline = async () => { throw Object.assign(new Error("x"), { key: "runtime.error.download_failed", params: { error: "offline" } }); };
  await assert.rejects(defaultPrepareParts("v2.0.0", { git, ensure: async () => ({}), ensureFfmpeg: offline }), (e) => e.key === "runtime.error.download_failed");
});
