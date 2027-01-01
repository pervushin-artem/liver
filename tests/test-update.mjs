// Обновление панели (console-core/update.mjs) настоящим git на временных репозиториях:
// «GitHub» — голый репозиторий с метками v1.0.0 и v1.1.0, «установка» — его клон.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { applyUpdate, backupSettings, checkForUpdate, compareVersions, currentVersion, defaultInstallHost, defaultPrepareParts } from "../console-core/update.mjs";
import { SHELL_REASONS } from "../console-core/window-shell.mjs";
import { GIT_SAFE_CONFIG, gitProgram, gitProxyEnv, gitRunner, isNetworkError } from "../console-core/git-exec.mjs";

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
  /** Правка main без метки — мелкое обновление (+0.0001). Возвращает её sha. */
  const commit = (subject) => {
    writeFileSync(join(work, "code.txt"), `${subject}\n`);
    git(work, "commit", "-q", "-am", subject);
    git(work, "push", "-q", remote, "HEAD", "--tags");
    return git(work, "rev-parse", "HEAD");
  };
  const home = join(root, "home");
  mkdirSync(home);
  writeFileSync(join(home, "config.json"), "{\"agents\":[]}\n");
  return { root, install, release, commit, env: { AGENT_CONSOLE_HOME: home }, cleanup: () => removeTestDir(root) };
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
    assert.equal(info.target, git(f.install, "rev-parse", "v1.1.0^{commit}"), "цель — правка (sha), а не имя метки");
    assert.match(info.notes, /Кнопка обновления/);
  } finally { f.cleanup(); }
});

test("обновление: код на новой версии, данные на месте, копия настроек сделана", async () => {
  const f = fixture();
  try {
    f.release("1.1.0", "1.1");
    await checkForUpdate({ root: f.install });
    const result = await applyUpdate("v1.1.0", { env: f.env, root: f.install, selfCheck: async () => {} });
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
    await assert.rejects(applyUpdate("v1.1.0", { env: f.env, root: f.install, selfCheck: async () => { throw new Error("boom"); } }),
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
  // «npm ci» в папке обновления: пишет версию по package-lock, который лежит рядом.
  const installLibs = async (_dir, cwd) => { mkdirSync(join(cwd, "node_modules")); writeFileSync(join(cwd, "node_modules", "version"), readFileSync(join(cwd, "package-lock.json"), "utf8")); };
  mkdirSync(join(f.install, "codex-bridge", "node_modules"));
  writeFileSync(installed, "старые\n");
  writeFileSync(lock, "новые\n");
  return { installLibs, libraries: () => readFileSync(installed, "utf8").trim() };
}
const boom = async () => { throw new Error("boom"); };
/** Настоящий git, в котором можно сломать отдельные команды. */
const brokenGit = (f, intercept) => async (args, options) => {
  await intercept(args);
  return gitRunner(f.install)(args, options);
};

test("библиотеки Codex: не скачались — прежняя версия не тронута; не прошла самопроверка — вернулись без сети", async () => {
  for (const stage of ["installLibs", "selfCheck"]) {
    const f = fixture();
    try {
      const deps = withDeps(f);
      f.release("1.1.0", "1.1");
      await checkForUpdate({ root: f.install });
      let calls = 0;
      const moved = [];
      const git = brokenGit(f, (args) => { if (args[0] === "merge") moved.push(args); });
      const installLibs = async (...args) => { calls++; await deps.installLibs(...args); if (stage === "installLibs") throw Object.assign(new Error("Command failed"), { stderr: "npm error code ENOTFOUND\nnpm error network offline\n" }); };
      const selfCheck = async () => { assert.equal(deps.libraries(), "новые"); throw new Error("boom"); };
      await assert.rejects(applyUpdate("v1.1.0", { env: f.env, root: f.install, git, selfCheck, installLibs }),
        (e) => (stage === "installLibs" ? e.key === "update.libs_failed" && e.params.error === "network offline" : e.key === "update.rolled_back"));
      assert.deepEqual([currentVersion(f.install), deps.libraries(), calls, moved.length], ["1.0.1", "старые", 1, stage === "installLibs" ? 0 : 1], stage);
      assert.equal(existsSync(join(f.install, ".liver-update")), false, "папка обновления убрана");
    } finally { f.cleanup(); }
  }
});

test("библиотеки Codex встали вместе с версией; package-lock не менялся — не трогаются", async () => {
  const f = fixture();
  try {
    const deps = withDeps(f);
    f.release("1.1.0", "1.1");
    await checkForUpdate({ root: f.install });
    await applyUpdate("v1.1.0", { env: f.env, root: f.install, selfCheck: async () => {}, installLibs: deps.installLibs });
    assert.deepEqual([currentVersion(f.install), deps.libraries()], ["1.1.0", "новые"]);
    f.release("1.2.0", "1.2");
    await checkForUpdate({ root: f.install });
    await applyUpdate("v1.2.0", { env: f.env, root: f.install, selfCheck: async () => {}, installLibs: boom });
    assert.deepEqual([currentVersion(f.install), deps.libraries()], ["1.2.0", "новые"]);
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
        const fake = async (args, options) => (mode === "молча ничего" && isRollback(args) ? "" : real(args, options));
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
        // Переход — merge или checkout без --force (откат — reset --hard или checkout --force).
        if (!(args[0] === "merge" || (args[0] === "checkout" && !args.includes("--force")))) return;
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
    await assert.rejects(applyUpdate("v1.1.0", { env: f.env, root: f.install, selfCheck: async () => {} }), (e) => e.key === "update.dirty" && e.params.files === "code.txt");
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

/** «npm ci» программы Liver (записывает, по какому package-lock) и закрытие её окна. */
const desktopStubs = (locks, closed) => ({
  installLibs: async (_dir, cwd) => {
    const lock = readFileSync(join(cwd, "package-lock.json"), "utf8").trim();
    locks.push(lock);
    mkdirSync(join(cwd, "node_modules"));
    writeFileSync(join(cwd, "node_modules", "version"), lock);
  },
  closeDesktop: async () => { closed.push(1); return false; },
  checkDesktop: async () => {},
});

test("программа Liver: Electron ставится заново, если поменялся её package-lock или его ещё нет", async () => {
  for (const [lockChanges, installed, expected] of [[true, true, 1], [false, true, 0], [false, false, 1]]) {
    const f = fixture();
    try {
      withDesktop(f, { lockChanges });
      f.release("1.1.0", "1.1");
      await checkForUpdate({ root: f.install });
      const locks = [];
      const closed = [];
      await applyUpdate("v1.1.0", { env: f.env, root: f.install, selfCheck: async () => {}, ...desktopStubs(locks, closed), desktopInstalled: () => installed });
      assert.equal(closed.length, expected, "окно закрывается, только когда меняются его файлы");
      assert.equal(locks.length, expected, JSON.stringify({ lockChanges, installed }));
      if (expected) assert.deepEqual(locks, [lockChanges ? "electron 2" : "electron 1"], "ставится по новому package-lock");
    } finally { f.cleanup(); }
  }
});

test("откат возвращает и Electron прежней версии, без сети", async () => {
  for (const installed of [true, false]) {
    const f = fixture();
    try {
      withDesktop(f, { lockChanges: true });
      f.release("1.1.0", "1.1");
      await checkForUpdate({ root: f.install });
      const locks = [];
      const place = join(f.install, "desktop", "node_modules", "version");
      if (installed) { mkdirSync(join(place, "..")); writeFileSync(place, "electron 1"); }
      await assert.rejects(applyUpdate("v1.1.0", { env: f.env, root: f.install, selfCheck: boom, ...desktopStubs(locks, []), desktopInstalled: () => installed }), (e) => e.key === "update.rolled_back");
      assert.deepEqual(locks, ["electron 2"], "возврат ничего не скачивает");
      assert.equal(readFileSync(place, "utf8"), installed ? "electron 1" : "electron 2", "не стоял — остаётся поставленный: без него программу не открыть");
    } finally { f.cleanup(); }
  }
});

const noop = { selfCheck: async () => {} };

// Владелец, 29.12.2026: каждая правка main — +0.0001 и приходит кнопкой «Обновление»;
// установщики — только с меток выпусков, а номер выпуска продолжает тот же счёт.
test("мелкие обновления — каждая правка main: номер +0.0001, «что нового» — строки с номерами", async () => {
  const f = fixture();
  try {
    f.release("1.3002.0", "Выпуск 1.3002");
    await checkForUpdate({ root: f.install });
    await applyUpdate("v1.3002.0", { env: f.env, root: f.install, ...noop });
    f.commit("fix: видео");
    const head = f.commit("fix: голос");
    let info = await checkForUpdate({ root: f.install });
    assert.deepEqual([info.current, info.latest, info.kind, info.target, info.patchTarget, info.patchVersion, info.count],
      ["1.3002.0", "1.3004.0", "patch", head, head, "1.3004.0", 2]);
    assert.equal(info.notes, "1.3004 — fix: голос\n1.3003 — fix: видео");
    assert.equal(info.patchNotes, info.notes);
    const result = await applyUpdate(info.target, { env: f.env, root: f.install, ...noop });
    assert.deepEqual([result.from, result.to, currentVersion(f.install)], ["1.3002.0", "1.3004.0", "1.3004.0"], "номер после обновления — новый");
    assert.equal(git(f.install, "symbolic-ref", "--short", "HEAD"), "main");
    assert.equal((await checkForUpdate({ root: f.install, fetch: false })).available, false);
    // Выпуск — правка, которая вписывает свой номер (1.3005), и метка на ней: счёт не сбивается.
    f.release("1.3005.0", "Что нового: быстрее");
    info = await checkForUpdate({ root: f.install });
    assert.deepEqual([info.latest, info.kind, info.count], ["1.3005.0", "patch", 1]);
    assert.equal(info.notes, "1.3005 — 1.3005.0\nЧто нового: быстрее", "слова метки выпуска — под её строкой");
    f.commit("fix: окна");
    info = await checkForUpdate({ root: f.install });
    assert.deepEqual([info.latest, info.count], ["1.3006.0", 2], "после метки номера идут дальше, а не заново");
  } finally { f.cleanup(); }
});

test("новая версия (2.0000) — кнопкой; мелкое своего номера — последняя правка перед ней", async () => {
  const f = fixture();
  try {
    f.release("1.3002.0", "Выпуск 1.3002");
    await checkForUpdate({ root: f.install });
    await applyUpdate("v1.3002.0", { env: f.env, root: f.install, ...noop });
    const last = f.commit("fix: последняя первой версии");
    f.release("2.0.0", "Вторая версия");
    const top = f.commit("fix: вторая");
    let info = await checkForUpdate({ root: f.install });
    assert.deepEqual([info.latest, info.kind, info.target, info.patchTarget, info.patchVersion, info.patchCount],
      ["2.0.1", "release", top, last, "1.3003.0", 1]);
    assert.equal(info.patchNotes, "1.3003 — fix: последняя первой версии");
    assert.match(info.notes, /^2\.0001 — fix: вторая\n2\.0000 — 2\.0\.0\nВторая версия\n1\.3003 — fix: последняя/);
    await applyUpdate(info.patchTarget, { env: f.env, root: f.install, ...noop });
    assert.equal(currentVersion(f.install), "1.3003.0");
    info = await checkForUpdate({ root: f.install, fetch: false });
    assert.deepEqual([info.kind, info.patchTarget], ["release", null], "мелких первой версии больше нет");
    await assert.rejects(applyUpdate("v1.3002.0", { env: f.env, root: f.install, ...noop }),
      (e) => e.key === "update.not_newer" && e.params.tag === "1.3002" && e.params.current === "1.3003");
    await applyUpdate(info.target, { env: f.env, root: f.install, ...noop });
    assert.equal(currentVersion(f.install), "2.0.1");
  } finally { f.cleanup(); }
});

test("новее ли — решает история git, а не номера; правка не из main и без метки не ставится", async () => {
  const f = fixture();
  try {
    f.release("1.3002.0", "Выпуск 1.3002");
    await checkForUpdate({ root: f.install });
    await applyUpdate("v1.3002.0", { env: f.env, root: f.install, ...noop });
    git(f.install, "config", "user.email", "test@example.com");
    git(f.install, "config", "user.name", "t");
    // Своя правка поверх последней: номер у копии больше, обновлять нечем.
    writeFileSync(join(f.install, "mine.txt"), "x\n");
    git(f.install, "add", "mine.txt");
    git(f.install, "commit", "-q", "-m", "mine");
    const mine = git(f.install, "rev-parse", "HEAD");
    let info = await checkForUpdate({ root: f.install });
    assert.deepEqual([info.current, info.available], ["1.3003.0", false]);
    await assert.rejects(applyUpdate(mine, { env: f.env, root: f.install, ...noop }), (e) => e.key === "update.no_tag", "своя правка — не из ветки обновлений");
    // Правка другой ветки GitHub — тоже не обновление.
    const work = join(f.root, "work");
    git(work, "checkout", "-q", "-b", "other");
    const other = f.commit("other branch");
    git(work, "checkout", "-q", "main");
    await checkForUpdate({ root: f.install });
    await assert.rejects(applyUpdate(other, { env: f.env, root: f.install, ...noop }), (e) => e.key === "update.no_tag");
    // main ушёл вперёд, а у копии своя правка: обновление есть, кнопка говорит слить вручную.
    f.commit("fix: main");
    info = await checkForUpdate({ root: f.install });
    assert.equal(info.available, true);
    await assert.rejects(applyUpdate(info.target, { env: f.env, root: f.install, ...noop }), (e) => e.key === "update.diverged");
    assert.equal(git(f.install, "rev-parse", "HEAD"), mine);
    await assert.rejects(applyUpdate("abc", { env: f.env, root: f.install }), (e) => e.key === "update.bad_tag");
  } finally { f.cleanup(); }
});

test("копия на отсоединённой метке (так ставил прежний код) обновляется до правки main", async () => {
  const f = fixture();
  try {
    f.release("1.3002.0", "Выпуск 1.3002");
    git(f.install, "fetch", "-q", "--tags", "origin");
    git(f.install, "checkout", "-q", "--detach", "v1.3002.0");
    const head = f.commit("fix: видео");
    const info = await checkForUpdate({ root: f.install });
    assert.deepEqual([info.current, info.latest, info.target], ["1.3002.0", "1.3003.0", head]);
    await applyUpdate(info.target, { env: f.env, root: f.install, ...noop });
    assert.deepEqual([currentVersion(f.install), git(f.install, "rev-parse", "HEAD")], ["1.3003.0", head]);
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
    const tracking = brokenGit(f, (args) => { if (args[0] === "merge" || args[0] === "checkout") order.push("checkout"); });
    const sha = git(f.install, "rev-parse", "v1.1.0^{commit}");
    await assert.rejects(applyUpdate("v1.1.0", { env: f.env, root: f.install, git: tracking, selfCheck: async () => {}, prepareParts: async (tag) => { order.push(`parts ${tag}`); throw new Error("нет сети"); } }),
      (e) => e.key === "update.parts_failed" && /нет сети/.test(e.params.error));
    assert.deepEqual(order, [`parts ${sha}`], "до перехода не дошло; части — той самой правки");
    assert.equal(currentVersion(f.install), "1.0.0");
    order.length = 0;
    await applyUpdate("v1.1.0", { env: f.env, root: f.install, git: tracking, selfCheck: async () => {}, prepareParts: async (tag) => { order.push(`parts ${tag}`); } });
    assert.deepEqual(order, [`parts ${sha}`, "checkout"]);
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

test("обновление: библиотеки консолей (Windows) новой версии ставятся заранее, из её кода и рядом с прежними", async () => {
  const f = fixture();
  try {
    f.release("1.1.0", "1.1");
    await checkForUpdate({ root: f.install });
    const order = [];
    await applyUpdate("v1.1.0", { env: f.env, root: f.install, prepareParts: async () => {}, installHost: async () => { order.push("host"); }, selfCheck: async () => { order.push("check"); } });
    assert.deepEqual(order, ["host", "check"]);
  } finally { f.cleanup(); }
  const root = mkdtempSync(join(tmpdir(), "ac-update-host-"));
  try {
    const put = (path, text) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text); };
    git(root, "init", "-q", "-b", "main");
    put("console-core/a.mjs", "");
    const commit = () => { git(root, "add", "console-core", "console-host"); git(root, "-c", "user.email=t@e", "-c", "user.name=t", "commit", "-q", "-m", "x"); };
    put("console-host/README", "");
    commit();
    const host = (platform = "win32") => defaultInstallHost("HEAD", { root, git: gitRunner(root), dir: join(root, ".liver-update", "host"), platform });
    assert.deepEqual(await host(), { skipped: true }, "нет package-lock — нечего");
    put("console-host/package-lock.json", "{}");
    // runtime.mjs новой версии — своим процессом: модули ядра этого процесса (прежней версии)
    // ему не достаются (выпуск 1.3071 откатывался на Windows из-за такой смеси).
    put("console-host/runtime.mjs", `import { existsSync, mkdirSync, writeFileSync } from "node:fs"; import { join } from "node:path";
      export const runtimeDir = (hostDir) => join(hostDir, "runtime", "abc");
      export const runtimeReady = (dir) => existsSync(join(dir, ".ready"));
      export async function installRuntime({ hostDir }) { const dir = runtimeDir(hostDir); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, ".ready"), String(process.pid)); }\n`);
    commit();
    // Стоит прежняя версия: её файлы и уже поставленные библиотеки не меняются.
    put("console-host/runtime.mjs", "прежняя\n");
    put("console-host/runtime/old/.ready", "1");
    put("console-host/runtime/abc/part", "недоделано");
    assert.deepEqual(await host("linux"), { skipped: true }, "не Windows — нечего");
    // На диске раньше, чем на месте: иначе после пропажи питания отметка .ready есть, а библиотеки пустые.
    const order = [];
    const [open, rename] = [fs.promises.open, fs.renameSync];
    fs.promises.open = (path, ...rest) => { order.push(`open ${basename(String(path))}`); return open(path, ...rest); };
    fs.renameSync = (from, to) => { order.push(`rename ${basename(String(to))}`); return rename(from, to); };
    syncBuiltinESMExports();
    let result;
    try { result = await host(); } finally { Object.assign(fs, { renameSync: rename }); fs.promises.open = open; syncBuiltinESMExports(); }
    assert.ok(order.includes("open .ready") && order.indexOf("open .ready") < order.indexOf("rename abc"), order.join("\n"));
    const ready = join(root, "console-host", "runtime", "abc", ".ready");
    assert.equal(readFileSync(ready, "utf8"), String(result.pid));
    assert.notEqual(result.pid, process.pid, "отдельным процессом Node");
    assert.deepEqual([existsSync(join(ready, "..", "part")), existsSync(join(root, "console-host", "runtime", "old", ".ready"))], [false, true]);
    assert.equal(readFileSync(join(root, "console-host", "runtime.mjs"), "utf8"), "прежняя\n");
    await host();
    assert.equal(readFileSync(ready, "utf8"), String(result.pid), "уже стоят — второй раз не ставятся");
  } finally { removeTestDir(root); }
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

test("части версии: программа окна из её таблицы; обновление не держит ничем и движка страниц не касается", async () => {
  const pkg = { shell: { version: "9.9.9" } };
  const git = async (args) => {
    if (args[1] === "v2.0.0:tools/package-parts.json") return JSON.stringify(pkg);
    throw new Error("нет");
  };
  const got = [];
  const shell = (result) => ({ git, ensure: async () => ({}), ensureShell: async (options) => { got.push(options); if (result instanceof Error) throw result; return result; } });
  await defaultPrepareParts("v2.0.0", shell({ state: "ready" }));
  assert.deepEqual([got[0].parts, got[0].engine], [pkg, null], "таблица — из самой версии");
  assert.ok(got[0].signal instanceof AbortSignal, "срок");
  for (const reason of SHELL_REASONS) await defaultPrepareParts("v2.0.0", shell({ state: "failed", reason, detail: "x" }));
  await defaultPrepareParts("v2.0.0", shell({ state: "busy" }));
  await defaultPrepareParts("v2.0.0", shell(new Error("x")));
});

// --- Находки независимой проверки (29.12.2026) -------------------------------------------------

const stubs = (f) => ({ env: f.env, root: f.install, selfCheck: async () => {}, prepareParts: async () => {}, installHost: async () => {} });

test("fetch: пересозданная метка и ветка с конфликтом имён не ломают проверку навсегда; удалённая метка уходит", async () => {
  const f = fixture();
  try {
    const work = join(f.root, "work");
    const remote = join(f.root, "remote.git");
    // Ветка feature у копии; на GitHub её заменили на feature/x — прежний fetch всех веток падал.
    git(work, "branch", "feature");
    git(work, "push", "-q", remote, "feature");
    git(f.install, "fetch", "-q", "origin");
    git(work, "push", "-q", remote, ":feature");
    git(work, "branch", "-D", "feature");
    git(work, "branch", "feature/x");
    git(work, "push", "-q", remote, "feature/x");
    f.release("1.1.0", "1.1");
    await checkForUpdate({ root: f.install });
    // Метку v1.1.0 пересоздали на другой правке.
    const again = f.commit("снова");
    git(work, "tag", "-f", "-a", "v1.1.0", "-m", "1.1 заново", again);
    git(work, "push", "-q", "-f", remote, "refs/tags/v1.1.0");
    assert.throws(() => git(f.install, "fetch", "--tags", "--quiet", "origin"), "прежняя команда — отказ (так копии и застревали)");
    const info = await checkForUpdate({ root: f.install });
    assert.equal(info.supported, true);
    assert.equal(git(f.install, "rev-parse", "v1.1.0^{commit}"), again, "метка — как на GitHub");
    assert.equal(info.target, again);
    // Метку удалили на GitHub — у копии её тоже нет (иначе номер считался бы от неё).
    git(work, "push", "-q", remote, ":refs/tags/v1.1.0");
    await checkForUpdate({ root: f.install });
    assert.equal(git(f.install, "tag", "--list", "v1.1.0"), "");
    assert.equal(git(f.install, "tag", "--list", "v1.0.0"), "v1.0.0");
  } finally { f.cleanup(); }
});

test("fetch: нет сети — offline (повтор скоро); иная ошибка git — её причина, offline: false", async () => {
  const f = fixture();
  try {
    git(f.install, "remote", "set-url", "origin", "https://127.0.0.1:9/liver.git");
    await assert.rejects(checkForUpdate({ root: f.install, proxyEnv: async () => ({}) }), (e) => e.offline === true && e.key === "update.offline");
    git(f.install, "remote", "set-url", "origin", join(f.root, "нет-такого.git"));
    await assert.rejects(checkForUpdate({ root: f.install }), (e) => e.offline === false && e.key === "update.fetch_failed" && e.params.error.length > 0);
  } finally { f.cleanup(); }
  assert.equal(isNetworkError({ stderr: "fatal: unable to access 'https://github.com/x/': Could not resolve host: github.com" }), true);
  assert.equal(isNetworkError({ stderr: "fatal: unable to access 'https://github.com/x/': schannel: failed to receive handshake, SSL/TLS connection failed" }), true);
  assert.equal(isNetworkError({ killed: true, stderr: "" }), true, "предел времени");
  for (const said of ["curl 56 Failure when receiving data from the peer", "curl 55 Failed sending data to the peer", "Operation too slow. Less than 1000 bytes/sec", "getaddrinfo() thread failed to start"]) {
    assert.equal(isNetworkError({ stderr: `error: ${said}` }), true, said);
  }
  assert.equal(isNetworkError({ stderr: " ! [rejected]        v1.1.0     -> v1.1.0  (would clobber existing tag)" }), false);
  assert.equal(isNetworkError({ stderr: "fatal: detected dubious ownership in repository at '/opt/Liver/app'" }), false);
  assert.equal(isNetworkError({ code: "ENOENT", message: "spawn git ENOENT" }), false);
});

/** Копия на второй правке main; потом main на «GitHub» переписывают (push --force). */
async function rewrittenFixture() {
  const f = fixture();
  const work = join(f.root, "work");
  const first = f.commit("первая");
  const second = f.commit("вторая");
  await checkForUpdate({ root: f.install });
  await applyUpdate(second, stubs(f));
  assert.equal(git(f.install, "rev-parse", "HEAD"), second);
  const force = () => git(work, "push", "-q", "-f", join(f.root, "remote.git"), "main");
  /** Правка новой истории — только у «разработчика», на «GitHub» её отправит force. */
  const local = (subject) => {
    writeFileSync(join(work, "code.txt"), `${subject}\n`);
    git(work, "commit", "-q", "-am", subject);
    return git(work, "rev-parse", "HEAD");
  };
  return { ...f, work, first, second, force, local };
}

test("main сдвинули назад: копия без своих правок предлагает и ставит вершину (с копией настроек)", async () => {
  const f = await rewrittenFixture();
  try {
    git(f.work, "reset", "-q", "--hard", f.first);
    f.force();
    const info = await checkForUpdate({ root: f.install });
    assert.deepEqual([info.available, info.rewritten, info.target, info.kind, info.patchTarget], [true, true, f.first, "release", null], "только кнопкой");
    const result = await applyUpdate(info.target, stubs(f));
    assert.equal(git(f.install, "rev-parse", "HEAD"), f.first);
    assert.equal(git(f.install, "symbolic-ref", "--short", "HEAD"), "main");
    assert.ok(existsSync(join(result.backup, "config.json")), "копия настроек — как всегда");
    assert.equal((await checkForUpdate({ root: f.install })).available, false);
  } finally { f.cleanup(); }
});

test("main переписали заново: копия без своих правок ставит новую вершину; со своими — отказ с понятным текстом", async () => {
  const f = await rewrittenFixture();
  try {
    git(f.work, "reset", "-q", "--hard", f.first);
    const fresh = f.local("новая история");
    f.force();
    const info = await checkForUpdate({ root: f.install });
    assert.deepEqual([info.available, info.rewritten, info.target], [true, true, fresh]);
    await applyUpdate(fresh, stubs(f));
    assert.equal(git(f.install, "rev-parse", "HEAD"), fresh);
  } finally { f.cleanup(); }
  const g = await rewrittenFixture();
  try {
    // Своя правка поверх — сдвинутый назад main её не трогает, «обновлений нет».
    git(g.install, "-c", "user.email=t@e", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "своё");
    const own = git(g.install, "rev-parse", "HEAD");
    git(g.work, "reset", "-q", "--hard", g.first);
    g.force();
    assert.equal((await checkForUpdate({ root: g.install })).available, false);
    await assert.rejects(applyUpdate(g.first, stubs(g)), (e) => e.key === "update.not_newer");
    // Переписанный main поверх своей правки — отказ: слить или сбросить решает человек.
    const fresh = g.local("новая история");
    g.force();
    const info = await checkForUpdate({ root: g.install });
    assert.deepEqual([info.available, info.rewritten], [true, false]);
    await assert.rejects(applyUpdate(fresh, stubs(g)), (e) => e.key === "update.diverged" && /git reset --hard/.test(e.message));
    assert.equal(git(g.install, "rev-parse", "HEAD"), own, "своя правка на месте");
  } finally { g.cleanup(); }
});

test("номер цели не узнать — обновление всё равно есть (кнопкой), а не «последняя версия»", async () => {
  const f = fixture();
  try {
    const sha = f.commit("правка");
    // describe цели не отвечает (её история без меток): номера нет.
    const blind = brokenGit(f, (args) => { if (args[0] === "describe" && args.at(-1) !== "HEAD") throw new Error("No names found"); });
    const info = await checkForUpdate({ root: f.install, git: blind });
    assert.deepEqual([info.available, info.latest, info.target, info.kind, info.patchTarget], [true, null, sha, "release", null]);
    assert.match(info.notes, /^правка$/m, "строки правок без номеров");
    const result = await applyUpdate(sha, { ...stubs(f), git: blind });
    assert.equal(git(f.install, "rev-parse", "HEAD"), sha);
    assert.ok(result.to);
  } finally { f.cleanup(); }
});

test("копии настроек: хранятся последние 10, чужие папки в backups не трогаются", () => {
  const f = fixture();
  try {
    const backups = join(f.env.AGENT_CONSOLE_HOME, "backups");
    mkdirSync(join(backups, "моя копия"), { recursive: true });
    mkdirSync(join(backups, "2026-01-01T00-00-00-000Z-vpre"), { recursive: true });
    writeFileSync(join(backups, "2026-01-01T00-00-00-000Z-v1.0.0"), "файл, не папка");
    const made = [];
    for (let i = 0; i < 12; i++) made.push(backupSettings(f.env, "1.3052.0", new Date(Date.UTC(2026, 11, 29, 10, i))));
    const left = readdirSync(backups).sort();
    assert.equal(left.filter((n) => /Z-v1\.3052\.0$/.test(n)).length, 10);
    assert.ok(!left.includes("2026-12-29T10-00-00-000Z-v1.3052.0"), "самые старые удалены");
    assert.ok(left.includes("моя копия") && left.includes("2026-01-01T00-00-00-000Z-v1.0.0"));
    assert.ok(existsSync(made.at(-1)));
    // Часы ушли назад — только что сделанная копия всё равно остаётся.
    const past = backupSettings(f.env, "1.3052.0", new Date(Date.UTC(2020, 0, 1)));
    assert.ok(existsSync(past));
  } finally { f.cleanup(); }
});

test("git: свой из установки, если есть; настройки человека, меняющие вывод, выключены", async () => {
  assert.equal(gitProgram("C:\\L\\app", { platform: "win32", exists: () => true }), "C:\\L\\app\\runtime\\git\\cmd\\git.exe");
  assert.equal(gitProgram("/opt/Liver/app", { platform: "linux", exists: () => true }), "/opt/Liver/app/runtime/bin/git");
  assert.equal(gitProgram("/x", { platform: "linux", exists: () => false }), "git");
  for (const setting of ["log.showSignature=false", "color.ui=never", "core.quotepath=off"]) assert.ok(GIT_SAFE_CONFIG.includes(setting), setting);
  const f = fixture();
  try {
    writeFileSync(join(f.install, "файл.txt"), "x\n");
    git(f.install, "add", "файл.txt");
    git(f.install, "config", "core.quotepath", "true");
    git(f.install, "config", "color.ui", "always");
    assert.match(git(f.install, "diff", "--cached", "--name-only"), /\\/, "своя настройка человека кавычит имя");
    assert.equal(await gitRunner(f.install)(["diff", "--cached", "--name-only"]), "файл.txt");
    assert.doesNotMatch(await gitRunner(f.install)(["log", "-1", "--format=%H %s"]), /\x1b/);
  } finally { f.cleanup(); }
});

test("прокси: на Windows git получает прокси системы, если своего у него нет", async () => {
  const fakeGit = (proxySet) => async (args) => {
    if (args[0] === "remote") return "https://github.com/pervushin-artem/liver.git";
    if (args[0] === "config") { if (proxySet) return "http://own:3128"; throw new Error("exit 1"); }
    throw new Error(`неожиданно: ${args.join(" ")}`);
  };
  const system = async () => "http://proxy.local:8080";
  assert.deepEqual(await gitProxyEnv({ git: fakeGit(false), env: {}, platform: "win32", systemProxy: system }), { HTTPS_PROXY: "http://proxy.local:8080" });
  assert.deepEqual(await gitProxyEnv({ git: fakeGit(true), env: {}, platform: "win32", systemProxy: system }), {}, "http.proxy у git — его и берёт");
  assert.deepEqual(await gitProxyEnv({ git: fakeGit(false), env: { HTTPS_PROXY: "http://x:1" }, platform: "win32", systemProxy: system }), {});
  assert.deepEqual(await gitProxyEnv({ git: fakeGit(false), env: {}, platform: "win32", systemProxy: async () => "" }), {}, "прокси нет");
  assert.deepEqual(await gitProxyEnv({ git: fakeGit(false), env: {}, platform: "linux", systemProxy: system }), {}, "Linux и macOS — переменные окружения");
});

test("переписанный main: файл вне git, который вершина заменила бы, — отказ без потерь; свои отправки в main — свои", async () => {
  const f = await rewrittenFixture();
  try {
    git(f.work, "reset", "-q", "--hard", f.first);
    writeFileSync(join(f.work, "new.txt"), "из новой истории\n");
    git(f.work, "add", "new.txt");
    const fresh = f.local("новая история");
    f.force();
    writeFileSync(join(f.install, "new.txt"), "мой файл\n");   // не в git у копии
    const info = await checkForUpdate({ root: f.install });
    assert.equal(info.rewritten, true);
    await assert.rejects(applyUpdate(fresh, stubs(f)), (e) => e.key === "update.checkout_failed");
    assert.equal(readFileSync(join(f.install, "new.txt"), "utf8"), "мой файл\n", "reset --keep, а не --hard");
    assert.equal(git(f.install, "rev-parse", "HEAD"), f.second);
  } finally { f.cleanup(); }
  const g = await rewrittenFixture();
  try {
    // Копия сама отправила правку в main (так работает разработчик), потом main сдвинули назад.
    git(g.install, "-c", "user.email=t@e", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "моя, отправлена");
    git(g.install, "push", "-q", "origin", "main");
    git(g.work, "fetch", "-q", join(g.root, "remote.git"), "main");
    git(g.work, "reset", "-q", "--hard", g.first);
    g.force();
    const info = await checkForUpdate({ root: g.install });
    assert.equal(info.available, false, "отправленное этой копией — её правки, сбрасывать их нельзя");
  } finally { g.cleanup(); }
});
