// Отложенная загрузка в долгоживущем процессе (console-core/lazy-import.mjs): панель обновилась под
// живым агентом — прежние модули в памяти, новые на диске. Отказ узнаётся, пишется в журнал и
// доходит до человека словами «нужен перезапуск», а не «нужен Python» или «команда не выполнилась».
// Исполнением: настоящие модули голоса и команд Telegram в копии, файлы которой меняются на ходу.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { StaleCodeError, lazyImport } from "../console-core/lazy-import.mjs";
import { translator } from "../console-core/i18n.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "lazy-import-"));
  t.after(() => removeTestDir(dir));
  return dir;
}

test("старый модуль в памяти, новый на диске: StaleCodeError на языке панели, причина — в журнале", async (t) => {
  const dir = tempDir(t);
  const file = (name, text) => { writeFileSync(join(dir, name), text); return pathToFileURL(join(dir, name)).href; };
  const base = file("base.mjs", "export const old = 1;\n");
  await import(base);
  file("base.mjs", "export const old = 1;\nexport const fresh = 2;\n");
  const late = file("late.mjs", 'import { fresh } from "./base.mjs";\nexport const value = fresh;\n');
  for (const lang of ["ru", "en"]) {
    const logged = [];
    const tr = translator(lang);
    await assert.rejects(lazyImport(() => import(late), { t: tr, log: (line) => logged.push(line) }), (error) => {
      assert.ok(error instanceof StaleCodeError);
      assert.equal(error.message, tr("code.updated"));
      assert.match(error.cause.message, /fresh/);
      return true;
    });
    assert.equal(logged.length, 1);
    assert.match(logged[0], /fresh/, "в журнале — чего не хватило");
  }
  // Прежний модуль ждёт файл, которого в новой версии нет.
  await assert.rejects(lazyImport(() => import(pathToFileURL(join(dir, "gone.mjs")).href), { log: () => {} }), StaleCodeError);
});

test("другие отказы — как есть: ошибка самого модуля, опечатка, нет пакета; удача — модуль", async (t) => {
  const dir = tempDir(t);
  const file = (name, text) => { writeFileSync(join(dir, name), text); return pathToFileURL(join(dir, name)).href; };
  const log = () => assert.fail("это не смесь версий");
  for (const [name, text] of [["throws.mjs", 'throw new Error("сбой");\n'], ["syntax.mjs", "const = 1;\n"], ["package.mjs", 'import "no-such-package-liver";\n']]) {
    await assert.rejects(lazyImport(() => import(file(name, text)), { log }), (error) => !(error instanceof StaleCodeError), name);
  }
  assert.equal((await lazyImport(() => import(file("fine.mjs", "export const a = 5;\n")), { log })).a, 5);
  // Так о том же говорит Bun: в нём работает Telegram-плагин.
  const bun = new SyntaxError("Export named 'fresh' not found in module '/app/base.mjs'.");
  await assert.rejects(lazyImport(async () => { throw bun; }, { log: () => {} }), StaleCodeError);
});

test("обновление под живым агентом: голосовое и команда /model отвечают «нужен перезапуск», процесс жив", { timeout: 120_000 }, (t) => {
  const dir = tempDir(t);
  const app = join(dir, "app");
  for (const part of ["console-core", "codex-bridge", "locales"]) {
    cpSync(join(ROOT, part), join(app, part), { recursive: true, filter: (path) => basename(path) !== "node_modules" });
  }
  mkdirSync(join(app, "web-panel", "public"), { recursive: true });
  cpSync(join(ROOT, "web-panel", "public", "i18n.js"), join(app, "web-panel", "public", "i18n.js"));
  const home = join(dir, "home");
  mkdirSync(home);
  writeFileSync(join(home, "settings.json"), JSON.stringify({ language: "en" }));
  const audio = join(dir, "voice.oga");
  writeFileSync(audio, "голос");
  const script = join(dir, "agent.mjs");
  writeFileSync(script, `
import { readFileSync, writeFileSync } from "node:fs";
import { transcribeVoice } from ${JSON.stringify(pathToFileURL(join(app, "codex-bridge", "voice-transcriber.mjs")).href)};
import { createPanelCommands } from ${JSON.stringify(pathToFileURL(join(app, "console-core", "telegram-commands.mjs")).href)};
const core = ${JSON.stringify(join(app, "console-core"))};
const edit = (name, change) => { const path = core + "/" + name; writeFileSync(path, change(readFileSync(path, "utf8"))); };
// Обновление: новое имя в модуле, который уже в памяти, и модули, которым оно нужно.
edit("fsutil.mjs", (text) => text + "\\nexport const addedByUpdate = 1;\\n");
for (const name of ["voice-runtime.mjs", "telegram-agent-setting.mjs"]) edit(name, (text) => 'import { addedByUpdate } from "./fsutil.mjs";\\n' + text);
const out = { sent: [], log: [] };
try { await transcribeVoice(${JSON.stringify(audio)}, { python: "no-such-python" }); out.voice = "вышло"; } catch (error) { out.voice = error.message; }
const commands = createPanelCommands({
  stateDir: ${JSON.stringify(home)}, agent: { engine: "claude", id: "cook" }, ownerOf: () => "5", log: (line) => out.log.push(line),
  call: async (method, payload) => { out.sent.push(payload.text); return { message_id: 1 }; },
});
const text = "/model";
await commands.command({ message_id: 7, date: 1, chat: { id: 5, type: "private" }, from: { id: 5 }, text, entities: [{ type: "bot_command", offset: 0, length: text.length }] }, { known: true });
process.stdout.write(JSON.stringify(out));
`);
  const env = { ...process.env, AGENT_CONSOLE_HOME: home, AGENT_CONSOLE_LANG: "en", LIVER_DATA_DIR: join(dir, "data"), AGENT_CONSOLE_VOICE_DIR: join(dir, "voice"), HOME: dir, USERPROFILE: dir };
  const out = JSON.parse(execFileSync(process.execPath, [script], { env, encoding: "utf8", windowsHide: true, timeout: 90_000, stdio: ["ignore", "pipe", "pipe"] }));
  const phrase = translator("en")("code.updated");
  assert.equal(out.voice, phrase, "не «нужен Python»");
  assert.equal(out.sent.length, 1);
  assert.ok(out.sent[0].includes(phrase), out.sent[0]);
  assert.ok(out.log.some((line) => line.includes("addedByUpdate")), "причина — в журнале команд");
});

test("долгоживущие процессы грузят модули панели только через lazyImport", () => {
  const files = [
    ...["codex-bridge", "claude-router", "secretary-bridge"].flatMap((dir) => readdirSync(join(ROOT, dir)).map((name) => `${dir}/${name}`)),
    ...readdirSync(join(ROOT, "console-core")).filter((name) => /^(telegram-|timer-listener)/.test(name)).map((name) => `console-core/${name}`),
  ].filter((name) => name.endsWith(".mjs"));
  // Загрузка при старте: статические модули только что взяты с того же диска.
  const atStart = new Map([["codex-bridge/bridge-config.mjs", 2]]);
  const bare = (text) => (text.match(/(?<!(?:lazyImport|late)\(\(\) => )\bimport\(\s*["']\./g) ?? []).length;
  const found = new Map(files.map((name) => [name, bare(readFileSync(join(ROOT, name), "utf8"))]).filter(([, n]) => n));
  assert.deepEqual([...found], [...atStart], "import() модуля панели — через lazyImport (docs/ЭТАЛОН-КОДА.md)");
  assert.equal(bare('const m = await import("./x.mjs");'), 1);
  assert.equal(bare('const m = await lazyImport(() => import("./x.mjs"));\nawait import("node:fs");'), 0);
});
