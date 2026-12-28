// Подготовка панели на Linux и macOS (install/setup.mjs): решения — с подменёнными
// программами, а на Linux и macOS ещё и настоящий запуск с --check (ничего не ставит).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { bundledCodexPath } from "../console-core/platform/codex-binary.mjs";
import { translator } from "../console-core/i18n.mjs";
import { checkMachine } from "../install/setup.mjs";

const SETUP = fileURLToPath(new URL("../install/setup.mjs", import.meta.url));

/** Машина, где всё есть; missing — программы, которые не запускаются. */
function machine({ missing = [], absent = [], ...options } = {}) {
  const calls = [];
  return {
    calls,
    check: () => checkMachine({
      platform: "linux", nodeVersion: "22.10.0", uid: 1000, home: "/home/u", codexPath: () => "/b/codex", t: translator("ru"),
      exists: (path) => !absent.includes(path) && path !== "/home/u/.local/bin/claude",
      run: async (program, args) => {
        calls.push([program, ...args].join(" "));
        if (missing.includes(program)) throw Object.assign(new Error("нет"), { stderr: "строка 1\nпричина" });
        return `${program} 1.0\nлишнее`;
      },
      ...options,
    }),
  };
}
const levels = (results, level) => results.filter((r) => r.level === level).map((r) => r.text).join("\n");

test("всё есть — ошибок нет; --check не ставит, без него npm ci — один раз", async () => {
  const dry = machine();
  const results = await dry.check();
  assert.equal(levels(results, "error") + levels(results, "warn"), "");
  assert.ok(!dry.calls.some((c) => c.startsWith("npm")), "проверка ничего не ставит");
  const full = machine({ install: true });
  assert.equal(levels(await full.check(), "error"), "");
  assert.deepEqual(full.calls.filter((c) => c.startsWith("npm")), ["npm ci --no-audit --no-fund"]);
  assert.equal(full.calls.at(-1), "/b/codex --version", "Codex проверен запуском после установки");
});

test("чего не хватает — названо; при ошибке ничего не ставится", async () => {
  for (const [options, expected] of [
    [{ uid: 0 }, /root/], [{ nodeVersion: "20.19.0" }, /нужен 22/], [{ missing: ["git"] }, /Нет git/], [{ absent: ["/bin/ps"] }, /procps/],
  ]) {
    const m = machine({ ...options, install: true });
    assert.match(levels(await m.check(), "error"), expected);
    assert.ok(!m.calls.some((c) => c.startsWith("npm")), String(expected));
  }
  const noClaude = await machine({ missing: ["claude"] }).check();
  assert.equal(levels(noClaude, "error"), "");
  assert.match(levels(noClaude, "warn"), /Claude Code не найден/);
  const noTmux = await machine({ missing: ["tmux"] }).check();
  assert.equal(levels(noTmux, "error"), "", "tmux нужен только общему режиму");
  assert.match(levels(noTmux, "warn"), /Нет tmux/);
  const noXdo = await machine({ missing: ["xdotool"] }).check();
  assert.equal(levels(noXdo, "error"), "", "компьютер — по желанию");
  assert.match(levels(noXdo, "warn"), /Управление компьютером не заработает без: xdotool \(apt install xdotool\)/);
  assert.match(levels(await machine({ platform: "darwin", missing: ["cliclick"] }).check(), "warn"), /cliclick/);
  assert.match(levels(await machine({ install: true, missing: ["npm"] }).check(), "error"), /не установились: строка 1 причина/);
});

test("Codex: не установлен, не запускается, не выпускается для этой системы — разные ответы", async () => {
  const absent = { missing: ["/b/codex"], absent: ["/b/codex"] };
  assert.match(levels(await machine(absent).check(), "warn"), /ещё не установлен/);
  assert.match(levels(await machine({ ...absent, install: true }).check(), "error"), /ещё не установлен/);
  assert.match(levels(await machine({ missing: ["/b/codex"] }).check(), "error"), /не запускается/);
  assert.match(levels(await machine({ codexPath: () => { throw new Error("Codex не выпускается для x"); } }).check(), "error"), /не выпускается/);
});

test("Windows — отказ без запуска программ; неизвестный параметр — справка", async () => {
  const m = machine({ platform: "win32" });
  assert.match(levels(await m.check(), "error"), /install\.ps1/);
  assert.deepEqual(m.calls, []);
  // Язык панели ещё не выбран (пустой AGENT_CONSOLE_HOME) — по-английски.
  const r = spawnSync(process.execPath, [SETUP, "--chek"], { windowsHide: true, encoding: "utf8", env: { ...process.env, AGENT_CONSOLE_HOME: join(tmpdir(), "ac-setup-no-lang") } });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^usage: node install\/setup\.mjs/);
  assert.match(levels(await machine({ platform: "win32", t: translator("en") }).check(), "error"), /^This command is for Linux and macOS/);
});

const skip = process.platform === "win32" ? "только Linux и macOS"
  : process.getuid() === 0 ? "тесты идут от root"
    : !existsSync(bundledCodexPath()) && "нет Codex моста (npm ci в codex-bridge)";
test("настоящая машина: --check находит Node, git, ps и запускает Codex", { skip }, () => {
  const r = spawnSync(process.execPath, [SETUP, "--check"], { windowsHide: true, encoding: "utf8", timeout: 120_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /ok +Node \d+/);
  assert.match(r.stdout, /ok +git version/);
  assert.match(r.stdout, /ok +Codex: .*\d+\.\d+/);
  assert.match(r.stdout, /только тестового бота|only a test bot/, "на языке панели этой машины");
});
