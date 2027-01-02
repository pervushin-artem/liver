// Решения своей оболочки окна (shell/answers.mjs; вход — shell/host.mjs): ответы на вопросы программы на Rust, общие с
// программой Electron правила и размеры. Само окно — tests/test-shell-window.mjs и cargo test.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { translator } from "../console-core/i18n.mjs";
import { SERVER_REVIVE_COOLDOWN_MS } from "../console-core/server-watch.mjs";
import { PAGE_RELEASE_MS, taskbarIdentity } from "../console-core/platform/desktop.mjs";
import { RELOGIN_MIN_MS, WINDOW, broken, failed, guard, login, navigate, shellUi, start, title } from "../shell/answers.mjs";
import { PROTOCOL } from "../shell/host.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = "http://127.0.0.1:4310";
const electron = readFileSync(join(ROOT, "desktop", "main.mjs"), "utf8");

test("размеры окна, срок входа и событие паузы — те же, что у программы Electron", () => {
  assert.ok(electron.includes(`width: ${WINDOW.width}, height: ${WINDOW.height}, minWidth: ${WINDOW.minWidth}, minHeight: ${WINDOW.minHeight}`));
  const [, background] = /--bg: #([0-9a-f]{6});/.exec(readFileSync(join(ROOT, "web-panel", "public", "style.css"), "utf8"));
  assert.equal(Buffer.from(WINDOW.background).toString("hex"), background, "фон окна — фон страницы панели");
  assert.equal(Number(/RELOGIN_MIN_MS = ([\d_]+)/.exec(electron)[1].replaceAll("_", "")), RELOGIN_MIN_MS);
});

test("запуск: профиль проверочной копии — рядом с её отчётом и только свой; секрет каждый раз новый", () => {
  const home = mkdtempSync(join(tmpdir(), "ac-shell-"));
  try {
    const env = { ...process.env, LIVER_TEST_REPORT: join(home, "report.jsonl") };
    const first = start({}, { env });
    assert.equal(first.do, "open");
    assert.equal(first.profile, join(home, "liver-profile"));
    if (process.platform !== "win32") assert.equal(statSync(first.profile).mode & 0o777, 0o700);
    assert.match(first.secret, /^[0-9a-f]{64}$/);
    assert.match(first.storeId, /^[0-9a-f]{32}$/);
    assert.equal(first.releaseAfterMs, PAGE_RELEASE_MS);
    assert.deepEqual(first.taskbar, taskbarIdentity(join(ROOT, "desktop")), "имя на панели задач — то же, что у программы Electron");
    assert.ok(electron.includes("app.setAppUserModelId(taskbar.id)"));
    const second = start({}, { env });
    assert.notEqual(second.secret, first.secret);
    assert.equal(second.storeId, first.storeId, "хранилище страницы у профиля одно");
    assert.ok(electron.includes(`executeJavaScript('${first.pauseScript}')`), "пауза — то же событие страницы");
  } finally { removeTestDir(home); }
});

test("вход: ссылка и её источник; отказ — страница ошибки с кнопкой повтора", async () => {
  const ok = await login({}, { link: async () => `${ORIGIN}/login?code=abc` });
  assert.deepEqual([ok.do, ok.url, ok.origin], ["load", `${ORIGIN}/login?code=abc`, ORIGIN]);
  assert.ok(ok.ui.tray.length);
  for (const question of [ok.ui.uninstall, ok.ui.reload]) assert.ok([question.title, question.detail, question.ok, question.cancel].every((text) => text && !text.startsWith("desktop.")), "вопрос — словами");
  const bad = await login({}, { link: async () => { throw new Error("<порт занят>"); } });
  assert.equal(bad.do, "page");
  assert.equal(bad.message, "<порт занят>");
  assert.match(bad.html, /&lt;порт занят&gt;/, "текст ошибки — не разметка");
  assert.match(bad.html, /href="liver:\/\/retry"/);
});

test("переходы: просьбы страницы, ссылка наружу, чужое — молча нет", async () => {
  const opened = [];
  const ask = (url, more = {}) => navigate({ url, origin: ORIGIN, ...more }, { open: async (target) => opened.push(target) });
  assert.deepEqual(await ask(`${ORIGIN}/liver-quit`), { do: "quit" });
  assert.deepEqual(await ask(`${ORIGIN}/liver-restarted`), { do: "login" });
  assert.deepEqual(await ask("liver://retry"), { do: "login" });
  assert.deepEqual(await ask(`${ORIGIN}/liver-relogin`, { sinceLoginMs: RELOGIN_MIN_MS }), { do: "login" });
  assert.deepEqual(await ask(`${ORIGIN}/liver-relogin`), { do: "login" }, "входа ещё не было");
  assert.equal((await ask(`${ORIGIN}/liver-relogin`, { sinceLoginMs: RELOGIN_MIN_MS - 1 })).do, "page", "сразу после входа — панель вход не принимает");
  for (const url of ["http://127.0.0.1:9/liver-quit", "file:///etc/passwd", "javascript:alert(1)", "http://localhost:1/", "ms-settings:", "about:blank"]) {
    assert.deepEqual(await ask(url), { do: "none" }, url);
  }
  assert.deepEqual(opened, []);
  assert.deepEqual(await ask("https://example.com/?a=1&b=2"), { do: "none" });
  assert.deepEqual(opened, ["https://example.com/?a=1&b=2"]);
});

test("меню: значок, правая кнопка в четырёх видах, строка меню — только у macOS", () => {
  const t = translator("en");
  const ui = shellUi({ t, uninstall: true, platform: "darwin" });
  assert.deepEqual(ui.tray.map((item) => item.id ?? item.kind), ["open", "reload", "pause", "separator", "quit"]);
  const roles = ui.context.map((items) => items.map((item) => (item.kind === "separator" ? "-" : `${item.role}${item.enabled ? "" : " off"}`)));
  assert.deepEqual(roles, [["selectAll"], ["copy", "-", "selectAll"], ["cut off", "copy off", "paste", "-", "selectAll"], ["cut", "copy", "paste", "-", "selectAll"]]);
  assert.ok(ui.appMenu[0].items.some((item) => item.id === "uninstall"));
  assert.ok(!shellUi({ t, uninstall: false, platform: "darwin" }).appMenu[0].items.some((item) => item.id === "uninstall"));
  // Открытое окно 0.1.2 переживает обновление панели, а его список ролей закрытый: новые пункты — только отдельным полем.
  const known = ["about", "hide", "hideOthers", "unhide", "quit", "undo", "redo", "cut", "copy", "paste", "selectAll"];
  const sent = [ui.tray, ...ui.context, ...ui.appMenu.map((column) => column.items)].flat();
  assert.deepEqual(sent.filter((item) => item.kind === "role" && !known.includes(item.role)), []);
  assert.deepEqual(ui.windowMenu, { label: "Window", items: [{ kind: "role", role: "minimize", label: "Minimize", enabled: true }, { kind: "role", role: "close", label: "Close Window", enabled: true }] });
  for (const platform of ["win32", "linux"]) { const { appMenu, windowMenu } = shellUi({ t, uninstall: false, platform }); assert.deepEqual([appMenu, windowMenu], [null, null]); }
  const labels = [...ui.tray, ...ui.context.flat(), ...[...ui.appMenu, ui.windowMenu].flatMap((column) => [column, ...column.items])].filter((item) => item.kind !== "separator").map((item) => item.label);
  for (const label of labels) assert.ok(label && !label.startsWith("desktop."), `нет текста: ${label}`);
});

test("сбой страницы и заголовок", () => {
  for (const kind of ["load", "crash"]) assert.match(failed({ kind, reason: "why" }).message, /why/);
  assert.match(title({ title: "Chats · Liver" }).title, /Liver/);
  assert.match(title({ title: "" }).title, /^Liver/);
});

test("окна не будет: причина запоминается и Liver открывается заново; проверочная копия — только выходит", async () => {
  const seen = [];
  const world = { runs: { count: (failure) => seen.push(failure) }, reopen: async (_env, options) => { seen.push(options); } };
  assert.deepEqual(await broken({ reason: "no WebView", silent: false, hidden: true }, { env: {}, ...world }), { do: "quit" });
  assert.deepEqual(await broken({ reason: "timeout", silent: true, hidden: false }, { env: {}, ...world }), { do: "quit" });
  assert.deepEqual(seen, [{ reason: "no WebView", kind: "unopened" }, { hidden: true, previous: true }, { reason: "timeout", kind: "unopened" }, { hidden: false, previous: true }]);
  assert.deepEqual(await broken({ reason: "x" }, { env: { LIVER_TEST_REPORT: "report" }, ...world }), { do: "quit" });
  assert.equal(seen.length, 4);
});

test("сторож: ответил — ничего, молчит — войти заново, остановлен нарочно или поднимали недавно — ждёт", async () => {
  const run = (input, answers, more = {}) => {
    const lines = new EventEmitter();
    let probes = 0;
    const probe = async () => { const answer = answers[probes++]; if (answer === undefined) lines.emit("close"); return answer ?? false; };
    return guard({ origin: ORIGIN, ...input }, { lines, probe, stopped: () => false, delay: () => 1, ...more }).then((reply) => ({ ...reply, probes }));
  };
  assert.deepEqual(await run({}, [false, true]), { do: "none", probes: 2 });
  assert.deepEqual(await run({}, [false, false, false, false]), { do: "login", probes: 3 });
  let stops = 3;
  assert.deepEqual(await run({}, [false, false, false, false], { stopped: () => stops-- > 0 }), { do: "login", probes: 3 }, "метка снята — счёт с начала");
  let clock = 0;
  const cooling = await run({ sinceReviveMs: 0 }, [false, false, false, false], { now: () => { clock += 20_000; return clock; } });
  assert.equal(cooling.do, "login");
  assert.ok(clock > SERVER_REVIVE_COOLDOWN_MS, "раньше паузы не поднимает");
  const closed = new EventEmitter();
  const waiting = guard({ origin: ORIGIN }, { lines: closed, probe: async () => false, stopped: () => false, delay: () => 60_000 });
  setTimeout(() => closed.emit("close"), 20);
  assert.deepEqual(await waiting, { do: "none" }, "окно закрылось — сторож вышел, не дожидаясь срока");
});

test("различия систем в Rust — только в shell/src/platform, у каждой системы один и тот же набор", () => {
  const src = join(ROOT, "shell", "src");
  const SYSTEM = /\bcfg!?\s*\(.*\b(windows|unix|target_os|target_family|target_vendor)\b|cfg_attr\((windows|unix|target)|consts::OS/;
  const files = readdirSync(src).filter((name) => name.endsWith(".rs"));
  assert.ok(files.includes("app.rs"), "обход не сломан");
  for (const file of files) for (const line of readFileSync(join(src, file), "utf8").split("\n")) assert.doesNotMatch(line, SYSTEM, file);
  assert.match('#[cfg(target_os = "linux")]', SYSTEM, "негатив-контроль");
  const exported = (...names) => names.flatMap((name) => [...readFileSync(join(src, "platform", name), "utf8").matchAll(/^pub (?:fn|struct|type|use .* as) (\w+)/gm)].map((found) => found[1])).sort();
  const windows = exported("windows.rs");
  assert.ok(windows.includes("build"));
  assert.deepEqual(exported("linux.rs", "unix.rs"), windows);
  assert.deepEqual(exported("macos.rs", "unix.rs"), windows);
});

test("программа спрашивает запуском: строка JSON на stdin, строка JSON в ответ; незнакомое — отказ; чужой протокол — наш номер", () => {
  const ask = (question, input, protocol = String(PROTOCOL)) => execFileSync(process.execPath, [join(ROOT, "shell", "host.mjs"), question, protocol].filter(Boolean), { input, encoding: "utf8", windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const reply = ask("title", '{"title":"Agents"}\n');
  assert.match(JSON.parse(reply).title, /^Agents · Liver/);
  assert.equal(reply.trim().split("\n").length, 1);
  assert.throws(() => ask("format", "{}\n"));
  assert.throws(() => ask("title", ""));
  assert.ok(readFileSync(join(ROOT, "shell", "src", "host.rs"), "utf8").includes(`pub const PROTOCOL: u32 = ${PROTOCOL};`), "номер у программы и у host.mjs один");
  // Вопрос и его данные другого протокола не читаются: они могут значить другое.
  for (const other of [String(PROTOCOL + 1), ""]) assert.deepEqual(JSON.parse(ask("format", "", other)), { do: "mismatch", protocol: PROTOCOL });
});
