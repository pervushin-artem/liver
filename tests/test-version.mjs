// Номера версий x.yyyy (console-core/version.mjs, решение владельца 27.12.2026): сравнение
// прежних и новых меток, показ «1.3001», мелкий шаг и новая версия, следующий номер выпуска
// (tools/next-version.mjs), та же формула показа на странице (web-panel/public/dash.js) и в
// заголовке окна программы Liver (desktop/tray-menu.mjs windowTitle). И главное для перехода:
// уже поставленная панель 1.3.0 своим прежним кодом видит новую метку v1.3001.0.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import test from "node:test";

import { translator } from "../console-core/i18n.mjs";
import { compareVersions, encodeVersion, formatVersion, isSmallStep, nextVersion, parseVersion, SEMVER_TAG } from "../console-core/version.mjs";
import { windowTitle } from "../desktop/tray-menu.mjs";
import { appScripts } from "./helpers/page-scripts.mjs";
import { nextRelease, writeVersion } from "../tools/next-version.mjs";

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

test("tools/next-version.mjs: метка из git, --write — VERSION и desktop/package.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-next-version-"));
  try {
    const git = (...args) => execFileSync("git", args, { windowsHide: true, cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "t");
    mkdirSync(join(dir, "desktop"));
    writeFileSync(join(dir, "VERSION"), "1.3.0\n");
    const pkg = `{\n  "name": "liver-desktop",\n  "version": "1.0.0",\n  "devDependencies": {\n    "electron": "45.8.2"\n  }\n}\n`;
    writeFileSync(join(dir, "desktop", "package.json"), pkg);
    git("add", ".");
    git("commit", "-q", "-m", "1.3");
    git("tag", "-a", "v1.3.0", "-m", "Liver 1.3");
    git("tag", "runtime-whisper-1.9.6");
    assert.deepEqual(nextRelease(dir), { tag: "v1.3001.0", version: "1.3001.0", shown: "1.3001" });
    const out = execFileSync(process.execPath, [join(ROOT, "tools", "next-version.mjs"), "--root", dir, "--write"], { windowsHide: true, encoding: "utf8" }).trim();
    assert.equal(out, "v1.3001.0");
    assert.equal(readFileSync(join(dir, "VERSION"), "utf8"), "1.3001.0\n");
    assert.equal(readFileSync(join(dir, "desktop", "package.json"), "utf8"), pkg.replace('"1.0.0"', '"1.3001.0"'), "меняется только version");
    git("tag", "-a", "v1.3001.0", "-m", "x");
    writeVersion(dir, nextRelease(dir).version);
    assert.equal(readFileSync(join(dir, "VERSION"), "utf8"), "1.3002.0\n");
  } finally { rmSync(dir, { recursive: true, force: true }); }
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
