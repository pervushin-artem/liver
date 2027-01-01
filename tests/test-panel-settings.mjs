// Настройки веб-панели (web-panel/settings.mjs): испорченный файл откладывается рядом и панель не
// запирает, уцелевшие секрет и порт остаются, секрет не попадает ни в одно сообщение.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL, fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { translator } from "../console-core/i18n.mjs";
import { DEFAULT_PORT, panelSettingsPath, readPanelSettings } from "../web-panel/settings.mjs";
import { cleanEnv } from "./helpers/clean-machine.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const SECRET = "panel-secret-must-not-leak-0123456789";

async function withHome(run) {
  const root = mkdtempSync(join(tmpdir(), "ac-settings-"));
  const env = cleanEnv(root);
  const home = env.AGENT_CONSOLE_HOME;
  mkdirSync(home, { recursive: true });
  const said = [];
  try {
    await run({
      env, home, said, path: panelSettingsPath(env),
      open: (options) => readPanelSettings(env, { create: true, log: (text) => said.push(text), ...options }),
      aside: () => readdirSync(home).filter((name) => name.startsWith("web-panel.json.corrupt-")),
      language: (lang) => writeFileSync(join(home, "settings.json"), JSON.stringify({ language: lang })),
    });
  } finally { removeTestDir(root); }
}

test("файла нет — создаётся один раз; верный файл не трогается, незнакомые поля целы", () => withHome(async ({ env, path, open, said, aside }) => {
  assert.throws(() => readPanelSettings(env), (error) => error.message === translator("en")("open.settings_missing", { path }));
  const created = open();
  assert.equal(created.port, DEFAULT_PORT);
  assert.match(created.secret, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(open(), created);
  assert.deepEqual(readPanelSettings(env), created);
  const own = `\uFEFF${JSON.stringify({ port: 50123, secret: SECRET, extra: { kept: true } })}`;
  writeFileSync(path, own);
  assert.deepEqual(open(), { port: 50123, secret: SECRET, extra: { kept: true } }, "метка BOM — не порча");
  assert.equal(readFileSync(path, "utf8"), own);
  assert.deepEqual([said, aside()], [[], []]);
}));

test("испорченный файл отложен рядом целиком, панель открывается, владельцу — фраза на языке панели, секрета в ней нет", () => withHome(async ({ env, path, open, said, aside, language }) => {
  for (const [lang, broken] of [["ru", `{"port": 50123, "secret": "${SECRET}"`], ["en", `${SECRET}`], ["en", ""]]) {
    language(lang);
    writeFileSync(path, broken);
    // Только прочитать — понятный отказ, файл на месте.
    assert.throws(() => readPanelSettings(env), (error) => error.message === translator(lang)("open.settings_bad", { path }));
    assert.equal(readFileSync(path, "utf8"), broken);

    const settings = open();
    assert.equal(settings.port, DEFAULT_PORT);
    assert.notEqual(settings.secret, SECRET);
    assert.deepEqual(readPanelSettings(env), settings);
    const [name, ...more] = aside();
    assert.deepEqual(more, []);
    assert.equal(readFileSync(join(path, "..", name), "utf8"), broken, "испорченное не стёрто");
    assert.deepEqual(said.splice(0), [translator(lang)("open.settings_corrupt", { aside: join(path, "..", name), port: DEFAULT_PORT })]);
    rmSync(join(path, "..", name));
  }
}));

test("в файле испорчено одно поле — второе остаётся прежним: работающую панель узнают по тому же секрету", () => withHome(async ({ path, open, said, aside }) => {
  const cases = [
    [{ secret: SECRET, extra: 1 }, { port: DEFAULT_PORT, secret: SECRET, extra: 1 }],
    [{ secret: SECRET, port: "50123" }, { port: DEFAULT_PORT, secret: SECRET }],
    [{ secret: SECRET, port: 70000 }, { port: DEFAULT_PORT, secret: SECRET }],
  ];
  for (const [broken, expected] of cases) {
    writeFileSync(path, JSON.stringify(broken));
    assert.deepEqual(open(), expected);
  }
  writeFileSync(path, JSON.stringify({ port: 50123, secret: "" }));
  const fresh = open();
  assert.equal(fresh.port, 50123);
  assert.match(fresh.secret, /^[A-Za-z0-9_-]{43}$/);
  for (const other of ["[]", "null", "7"]) { writeFileSync(path, other); assert.equal(open().port, DEFAULT_PORT); }
  assert.equal(said.length, 7);
  assert.ok(!said.join("\n").includes(SECRET));
  assert.ok(aside().length >= 1);
}));

test("файл не прочитать (занят, нет прав) — понятный отказ с кодом, файл не заменён", () => withHome(async ({ path, open, said, aside }) => {
  // Каталог на месте файла: чтение — EISDIR на любой системе и при любых правах.
  mkdirSync(path);
  assert.throws(() => open(), (error) => error.message === translator("en")("open.settings_unreadable", { path, code: "EISDIR" }));
  assert.deepEqual([readdirSync(path), said, aside()], [[], [], []]);
}));

test("новые настройки не записались — испорченный файл снова на месте, и следующий запуск берёт из него секрет", () => withHome(async ({ path, open, said, aside }) => {
  const broken = JSON.stringify({ secret: SECRET, port: "x" });
  writeFileSync(path, broken);
  const t = translator("en");
  const write = () => {
    // О переносе уже сказано: оборвись работа здесь, владелец знает, где его файл.
    assert.deepEqual(said, [t("open.settings_corrupt", { aside: join(path, "..", aside()[0]), port: DEFAULT_PORT })]);
    throw Object.assign(new Error(`нет места ${SECRET}`), { code: "ENOSPC" });
  };
  assert.throws(() => open({ write }), (error) => error.message === t("open.settings_unreadable", { path, code: "ENOSPC" }));
  assert.equal(readFileSync(path, "utf8"), broken);
  assert.deepEqual([aside(), said[1], said.length], [[], t("open.settings_returned", { path }), 2]);
  assert.deepEqual(open(), { secret: SECRET, port: DEFAULT_PORT });
}));

test("замок потерян, пока настройки создавались, — чужие настройки не затираются", () => withHome(async ({ home, path, env }) => {
  writeFileSync(path, "{");
  const other = { port: 50123, secret: SECRET };
  // Фраза о переносе — между переносом и записью: здесь замок достаётся другому запуску, и он создаёт свои.
  const log = () => { writeFileSync(join(home, "web-panel.lock"), JSON.stringify({ pid: process.pid, token: "other" })); writeFileSync(path, JSON.stringify(other)); };
  assert.throws(() => readPanelSettings(env, { create: true, log }), (error) => error.message === translator("en")("open.settings_unreadable", { path, code: "EBUSY" }));
  assert.deepEqual(readPanelSettings(env), other);
}));

test("сбой папки или замка назван своим путём, а не файлом настроек", () => withHome(async ({ env, home, open }) => {
  writeFileSync(join(home, "web-panel.json"), "{");
  // Папка данных — файл: каталог на его месте не создать на любой системе и при любых правах.
  const blocked = join(home, "file");
  writeFileSync(blocked, "");
  const inside = join(blocked, "home");
  const error = (() => { try { readPanelSettings({ ...env, AGENT_CONSOLE_HOME: inside }, { create: true, log: () => {} }); } catch (e) { return e; } return null; })();
  assert.ok(error?.message.includes(blocked), error?.message);
  assert.ok(!error.message.includes("web-panel.json"), error.message);
  assert.equal(open().port, DEFAULT_PORT);
}));

test("несколько запусков разом — у всех один секрет", () => withHome(async ({ env, path }) => {
  writeFileSync(path, "{");
  const module = pathToFileURL(fileURLToPath(new URL("../web-panel/settings.mjs", import.meta.url))).href;
  const code = `const { readPanelSettings } = await import(${JSON.stringify(module)}); console.log(readPanelSettings(process.env, { create: true }).secret);`;
  const runs = await Promise.all(Array.from({ length: 4 }, () => promisify(execFile)(process.execPath, ["--input-type=module", "-e", code], { env, windowsHide: true, timeout: 60_000 })));
  const secrets = new Set(runs.map(({ stdout }) => stdout.trim()));
  assert.equal(secrets.size, 1);
  assert.deepEqual([...secrets], [JSON.parse(readFileSync(path, "utf8")).secret]);
  // Сказал тот, кто отложил, — и в server.log: окно Liver вывод open.mjs при удаче не показывает.
  assert.equal(runs.filter(({ stderr }) => stderr.includes(".corrupt-")).length, 1);
  assert.match(readFileSync(join(path, "..", "server.log"), "utf8"), / settings: .*\.corrupt-/);
}));
