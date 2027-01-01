// Номера версий x.yyyy (console-core/version.mjs, решение владельца 27.12.2026): сравнение
// прежних и новых меток, показ «1.3001», мелкий шаг и новая версия, следующий номер выпуска
// (tools/next-version.mjs), та же формула показа на странице (web-panel/public/dash.js) и в
// заголовке окна программы Liver (desktop/tray-menu.mjs windowTitle). И главное для перехода:
// уже поставленная панель 1.3.0 своим прежним кодом видит новую метку v1.3001.0.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import test from "node:test";

import { translator } from "../console-core/i18n.mjs";
import { compareVersions, encodeVersion, formatVersion, isSmallStep, nextVersion, parseVersion, SEMVER_TAG, versionFile } from "../console-core/version.mjs";
import { windowTitle } from "../desktop/tray-menu.mjs";
import { appScripts } from "./helpers/page-scripts.mjs";
import { PREPARED_PARTS, checkRelease, lastRelease, nextRelease, patchesSinceRelease, releaseDue, writeVersion } from "../tools/next-version.mjs";
import { currentVersion, versionAt, versionFromDescribeText } from "../console-core/code-version.mjs";

const ROOT = join(import.meta.dirname, "..");

test("прежние метки — Y·1000 + Z, новые — само Y; показ всегда с четырьмя цифрами", () => {
  assert.deepEqual([parseVersion("1.3.0").value, parseVersion("v1.2.1").value, parseVersion("1.3001.0").value], [3000, 2001, 3001]);
  assert.equal(parseVersion("1.3001.0").newStyle, true);
  assert.equal(parseVersion("1.3.0").newStyle, false);
  assert.equal(formatVersion("1.3001.0"), "1.3001");
  assert.equal(formatVersion("v1.3001.0"), "1.3001");
  assert.equal(formatVersion("1.3.0"), "1.3000");
  assert.equal(formatVersion("1.2.1"), "1.2001");
  assert.equal(formatVersion("1.0.0"), "1.0000");
  assert.equal(formatVersion("2.0.1"), "2.0001");
  assert.equal(formatVersion(""), "");
  assert.equal(formatVersion(null), "");
});

test("сравнение: прежние и новые метки вперемешку — по старшему номеру и значению", () => {
  assert.equal(compareVersions("1.3001.0", "1.3.0"), 1);
  assert.equal(compareVersions("1.3.0", "1.3001.0"), -1);
  assert.equal(compareVersions("1.3000.0", "1.3.0"), 0, "одно и то же значение — одна версия");
  assert.equal(compareVersions("1.10.0", "1.9.9"), 1);
  assert.equal(compareVersions("v1.0.0", "1.0.0"), 0);
  assert.equal(compareVersions("2.0.0", "1.9999.0"), 1);
  const mixed = ["v1.3002.0", "v1.0.0", "v1.3.0", "v2.0.0", "v1.2.1", "v1.3001.0", "v1.1.0", "v1.2.0", "v1.3010.0"];
  assert.deepEqual([...mixed].sort(compareVersions), ["v1.0.0", "v1.1.0", "v1.2.0", "v1.2.1", "v1.3.0", "v1.3001.0", "v1.3002.0", "v1.3010.0", "v2.0.0"]);
  assert.deepEqual([...mixed].sort(compareVersions).map(formatVersion), ["1.0000", "1.1000", "1.2000", "1.2001", "1.3000", "1.3001", "1.3002", "1.3010", "2.0000"]);
});

test("мелкий шаг: у новых меток — любой внутри старшего номера, у прежних — своя X.Y", () => {
  assert.equal(isSmallStep("v1.3001.0", "1.3.0"), true, "первый выпуск x.yyyy после 1.3.0 — мелкий");
  assert.equal(isSmallStep("v1.3005.0", "1.3001.0"), true);
  assert.equal(isSmallStep("v2.0.0", "1.3005.0"), false, "смена старшего номера — новая версия");
  assert.equal(isSmallStep("v1.0.2", "1.0.0"), true, "прежние: исправление своей X.Y");
  assert.equal(isSmallStep("v1.1.0", "1.0.2"), false, "прежние: новая X.Y — версия");
  assert.equal(isSmallStep("v2.0.1", "2.0.0"), true);
});

test("следующий номер: последняя метка + 0.0001; меньше 1000 — прежним видом, чтобы читалось так же", () => {
  assert.equal(nextVersion(["v1.0.0", "v1.3.0", "v1.2.1", "runtime-whisper-1.9.6"]), "v1.3001.0");
  assert.equal(nextVersion(["v1.3.0", "v1.3001.0"]), "v1.3002.0");
  // Метка по-старому после перехода совпала бы с новой: выпуск останавливается с объяснением.
  assert.throws(() => nextVersion(["v1.3.0", "v1.3001.0", "v1.3.1"]), /v1\.3001\.0 и v1\.3\.1|v1\.3\.1 и v1\.3001\.0/);
  assert.equal(nextVersion(["v1.3001.0"], { major: true }), "v2.0.0");
  assert.equal(nextVersion(["v2.0.0"]), "v2.0.1");
  assert.equal(formatVersion(nextVersion(["v2.0.999"])), "2.1000");
  for (const value of [0, 1, 999, 1000, 3001]) assert.equal(parseVersion(encodeVersion(1, value)).value, value);
  for (const tag of ["v1.3001.0", "v2.0.1"]) assert.match(tag, SEMVER_TAG);
});

/** Временный репозиторий с VERSION и desktop/package.json; commit(msg) — правка, tag(t) — метка. */
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "ac-next-version-"));
  const git = (...args) => execFileSync("git", args, { windowsHide: true, cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "t");
  mkdirSync(join(dir, "desktop"));
  writeFileSync(join(dir, "VERSION"), "1.3002.0\n");
  const pkg = `{\n  "name": "liver-desktop",\n  "version": "1.3002.0",\n  "devDependencies": {\n    "electron": "45.8.2"\n  }\n}\n`;
  writeFileSync(join(dir, "desktop", "package.json"), pkg);
  git("add", ".");
  git("commit", "-q", "-m", "1.3002");
  git("tag", "-a", "v1.3002.0", "-m", "Liver 1.3002");
  git("tag", "runtime-whisper-1.9.6");
  let n = 0;
  const commit = (msg = `fix ${++n}`) => { writeFileSync(join(dir, "code.txt"), `${msg}\n`); git("add", "code.txt"); git("commit", "-q", "-m", msg); };
  return { dir, git, pkg, commit, cleanup: () => removeTestDir(dir) };
}

test("номер правки — метка + правки после неё; без git и меток — VERSION", () => {
  assert.equal(versionFromDescribeText("v1.3002.0-50-gc1561f3"), "1.3052.0");
  assert.equal(versionFromDescribeText("v1.1.0-0-gabc1234"), "1.1.0", "на самой метке — её запись как есть");
  assert.equal(versionFromDescribeText("v1.3.0-1-gabc1234"), "1.3001.0", "после прежней метки — счёт x.yyyy");
  assert.equal(versionFromDescribeText("v2.0.0-3-gabc1234"), "2.0.3");
  for (const bad of ["", "runtime-whisper-1.9.6-2-gabc", "v1.3002.0", "v1.3002.0-x-gabc"]) assert.equal(versionFromDescribeText(bad), null, bad);
  const r = repo();
  try {
    assert.equal(currentVersion(r.dir), "1.3002.0");
    r.commit(); r.commit();
    assert.equal(currentVersion(r.dir), "1.3004.0", "вершина сдвинулась — номер новый (запомненный не держится)");
    // Слитая ветка — одна правка main (по первым родителям), сколько бы в ней ни было своих.
    r.git("checkout", "-q", "-b", "side");
    r.commit(); r.commit(); r.commit();
    r.git("checkout", "-q", "main");
    r.git("merge", "-q", "--no-ff", "-m", "merge", "side");
    assert.equal(currentVersion(r.dir), "1.3005.0");
    // Метка выпуска на правке с её номером не меняет номера дальше.
    r.git("tag", "-a", "v1.3005.0", "-m", "x");
    r.commit();
    assert.equal(currentVersion(r.dir), "1.3006.0");
    assert.equal(versionAt(r.dir, "HEAD~1"), "1.3005.0");
    // Не клон (архив с GitHub) — номер из VERSION.
    const plain = join(r.dir, "plain");
    mkdirSync(plain);
    writeFileSync(join(plain, "VERSION"), "1.3002.0\n");
    assert.equal(currentVersion(plain), "1.3002.0");
  } finally { r.cleanup(); }
});

test("tools/next-version.mjs: выпуск — номер правки + 1, --write — VERSION и desktop/package.json, --check сверяет", () => {
  const r = repo();
  try {
    for (let i = 0; i < 50; i++) r.commit();
    assert.equal(patchesSinceRelease(r.dir), 50);
    assert.deepEqual(nextRelease(r.dir), { tag: "v1.3053.0", version: "1.3053.0", shown: "1.3053" }, "main 1.3052 — выпуск 1.3053: сама правка выпуска +1");
    const out = execFileSync(process.execPath, [join(ROOT, "tools", "next-version.mjs"), "--root", r.dir, "--write"], { windowsHide: true, encoding: "utf8" }).trim();
    assert.equal(out, "v1.3053.0");
    assert.equal(readFileSync(join(r.dir, "VERSION"), "utf8"), "1.3053.0\n");
    assert.equal(readFileSync(join(r.dir, "desktop", "package.json"), "utf8"), r.pkg.replace('"1.3002.0"', '"1.3053.0"'), "меняется только version");
    assert.throws(() => checkRelease(r.dir), /1\.3053.*1\.3052/, "до коммита выпуска номер правки ещё прежний");
    r.git("commit", "-q", "-am", "Выпуск 1.3053");
    assert.equal(checkRelease(r.dir), "v1.3053.0");
    r.git("tag", "-a", "v1.3053.0", "-m", "x");
    assert.equal(currentVersion(r.dir), "1.3053.0", "метка не сдвигает номер");
    assert.throws(() => checkRelease(r.dir), /уже есть/);
    // Между --write и коммитом пролезла правка — выпуск с неверным номером не пройдёт.
    writeVersion(r.dir, nextRelease(r.dir).version);
    r.commit("чужая правка");
    r.git("commit", "-q", "-am", "Выпуск");
    assert.throws(() => checkRelease(r.dir), /VERSION 1\.3054, а номер этой правки 1\.3055/);
    r.git("reset", "-q", "--hard", "v1.3053.0");
    // Новая версия: VERSION — 2.0.0, метка на правке выпуска даёт 2.0000.
    writeVersion(r.dir, nextRelease(r.dir, { major: true }).version);
    r.git("commit", "-q", "-am", "Выпуск 2.0000");
    assert.equal(checkRelease(r.dir), "v2.0.0");
  } finally { r.cleanup(); }
});

test("напоминание о выпуске: раз в месяц или когда менялся код установщика; само ничего не выпускает", () => {
  const day = 86_400_000;
  const at = Date.parse("2026-12-01T00:00:00Z");
  assert.equal(releaseDue({ releasedAt: at, now: at + 5 * day, installerChanged: [] }).due, false);
  assert.equal(releaseDue({ releasedAt: at, now: at + 31 * day, installerChanged: [] }).due, true);
  assert.deepEqual(releaseDue({ releasedAt: at, now: at + day, installerChanged: ["install/package/windows.iss"] }), { due: true, days: 1, installerChanged: ["install/package/windows.iss"] });
});

test("напоминание о выпуске: часть, которую установщик ещё не кладёт, его не зовёт; прочие — зовут", () => {
  const r = repo();
  const table = (parts) => {
    mkdirSync(join(r.dir, "tools"), { recursive: true });
    writeFileSync(join(r.dir, "tools", "package-parts.json"), JSON.stringify(parts));
    r.git("add", "tools");
    r.git("commit", "-q", "-m", "parts");
    return lastRelease(r.dir).installerChanged;
  };
  try {
    const [prepared] = PREPARED_PARTS;
    assert.deepEqual(table({ node: { version: "1" } }), ["tools/package-parts.json"], "таблицы в метке не было");
    r.git("tag", "-a", "v1.3003.0", "-m", "x");
    assert.deepEqual(table({ node: { version: "1" }, [prepared]: { version: "1" } }), []);
    assert.deepEqual(table({ node: { version: "1" }, [prepared]: { version: "2" } }), []);
    assert.deepEqual(table({ node: { version: "2" }, [prepared]: { version: "2" } }), ["tools/package-parts.json"]);
  } finally { r.cleanup(); }
});

test("выпуск: VERSION — номер последней метки, метки нового счёта — номер своей правки", (t) => {
  const git = (...args) => execFileSync("git", args, { windowsHide: true, cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  let last;
  try { last = git("describe", "--tags", "--abbrev=0", "--first-parent", "--match", "v[0-9]*", "HEAD"); }
  catch { return t.skip("нет истории или меток (мелкий клон автопроверки)"); }
  assert.equal(versionFile(ROOT), last.slice(1), `VERSION ${versionFile(ROOT)}, а последняя метка ${last}: выпуск — tools/next-version.mjs --write и --check`);
  // С перехода на счёт правок (после v1.3002.0) каждая метка — номер своей правки: прежний номер + 1.
  const tags = git("tag", "--list", "v*", "--merged", "HEAD").split(/\r?\n/).filter((tag) => SEMVER_TAG.test(tag) && compareVersions(tag, "v1.3002.0") > 0);
  for (const tag of tags) {
    assert.equal(git("show", `${tag}:VERSION`), tag.slice(1), `${tag}: VERSION в ней другой`);
    const before = versionAt(ROOT, `${tag}^`);
    const p = parseVersion(tag), b = parseVersion(before);
    const ok = (p.major === b.major && p.value === b.value + 1) || (p.major === b.major + 1 && p.value === 0);
    assert.ok(ok, `${tag} после ${before}: номера сбились бы`);
  }
});

// Код v1.3.0 (console-core/update.mjs того выпуска) дословно: его исполняют панели, которые
// ещё не обновились. Новую метку они должны принять и увидеть новее своей.
const OLD_SEMVER_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;
function oldCompareVersions(a, b) {
  const pa = String(a).replace(/^v/, "").split(".").map(Number);
  const pb = String(b).replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return Math.sign(d);
  }
  return 0;
}
function oldSameLine(a, b) {
  const [ma, na] = String(a).replace(/^v/, "").split(".");
  const [mb, nb] = String(b).replace(/^v/, "").split(".");
  return ma === mb && na === nb;
}

test("панель 1.3.0 прежним кодом видит v1.3001.0: метка принята, она новее — «вышла версия» с кнопкой", () => {
  const tags = ["v1.0.0", "v1.2.1", "v1.3.0", "v1.3001.0", "runtime-whisper-1.9.6"].filter((t) => OLD_SEMVER_TAG.test(t));
  assert.deepEqual(tags, ["v1.0.0", "v1.2.1", "v1.3.0", "v1.3001.0"]);
  tags.sort((a, b) => oldCompareVersions(b, a));
  assert.equal(tags[0], "v1.3001.0", "самая новая для прежнего кода");
  assert.equal(oldCompareVersions("1.3001.0", "1.3.0"), 1);
  assert.equal(oldSameLine("v1.3001.0", "1.3.0"), false, "для прежнего кода — новая версия, кнопкой");
  // И дальше: с 1.3001 прежний код уже не работает — новые выпуски сравнивает новый.
  assert.equal(oldCompareVersions("1.3002.0", "1.3001.0"), 1, "и прежний код не перепутал бы порядок");
});

test("страница показывает версию той же формулой (dash.js formatVersion): «Обновление 1.3001»", () => {
  const sandbox = {};
  sandbox.globalThis = sandbox;
  sandbox.Intl = Intl;
  runInNewContext(readFileSync(join(ROOT, "web-panel", "public", "dash.js"), "utf8"), sandbox, { filename: "dash.js" });
  const page = sandbox.AgentDash.formatVersion;
  for (const v of ["1.3001.0", "v1.3001.0", "1.3.0", "1.2.1", "1.0.0", "2.0.1", "1.10000.0", "", null, undefined]) {
    assert.equal(page(v), formatVersion(v), `формулы разошлись на ${v}`);
  }
  const ru = translator("ru"), en = translator("en");
  assert.equal(ru("update.available_patch", { version: page("1.3001.0") }), "Обновление 1.3001");
  assert.equal(en("update.available_patch", { version: page("1.3001.0") }), "Update 1.3001");
  assert.equal(ru("update.available_release", { version: page("2.0.0") }), "Вышла версия 2.0000");
  // Все показы версий в коде страницы (app-*.js, app.js) — через ver() (formatVersion), а не сырым номером.
  const app = appScripts().map((name) => readFileSync(join(ROOT, "web-panel", "public", name), "utf8")).join("\n");
  assert.doesNotMatch(app, /version: (update|n|result)\??\.[\w.]+\s*[,}]/, "версия показана без formatVersion");
  assert.doesNotMatch(app, /\{ from: n\.from/);
});

test("заголовок окна программы Liver всегда с версией", () => {
  assert.equal(windowTitle("", "1.3001"), "Liver 1.3001");
  assert.equal(windowTitle("Liver", "1.3001"), "Liver 1.3001", "страница ошибки программы");
  assert.equal(windowTitle("Liver 1.3001", "1.3001"), "Liver 1.3001", "страница панели уже с версией");
  assert.equal(windowTitle("Liver 1.3002", "1.3001"), "Liver 1.3002", "версия сервера страницы главнее");
  assert.equal(windowTitle("Мои агенты · Liver 1.3001", "1.3001"), "Мои агенты · Liver 1.3001");
  assert.equal(windowTitle("Остановлено", "1.3001"), "Остановлено · Liver 1.3001");
  assert.equal(windowTitle("", ""), "Liver");
  const main = readFileSync(join(ROOT, "desktop", "main.mjs"), "utf8");
  assert.match(main, /on\("page-title-updated"[\s\S]{0,120}preventDefault\(\)[\s\S]{0,80}setTitle\(windowTitle\(/, "заголовок страницы не заменяет версию");
  assert.match(main, /title: windowTitle\("", shownVersion\(\)\)/);
});

test("запасной номер из VERSION (git не ответил) — запоминается на минуту: заголовок окна не ждёт git каждый раз", () => {
  const dir = mkdtempSync(join(tmpdir(), "liver-version-fallback-"));
  try {
    // .git есть, но это не клон: describe не отвечает.
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, "VERSION"), "1.3002.0\n");
    let time = 1_000_000;
    const now = () => time;
    assert.equal(currentVersion(dir, { now }), "1.3002.0");
    writeFileSync(join(dir, "VERSION"), "1.3003.0\n");
    time += 30_000;
    assert.equal(currentVersion(dir, { now }), "1.3002.0", "в пределах минуты — запомненный, без нового запуска git");
    time += 31_000;
    assert.equal(currentVersion(dir, { now }), "1.3003.0", "минута прошла — спрашивается снова");
  } finally { removeTestDir(dir); }
});
