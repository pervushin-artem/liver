// Адрес канала роутера чатов (console-core/platform/endpoint.mjs). Найдено полным прогоном
// на Linux и macOS 30.11.2026: там `\\.\pipe\…` — файл в рабочей папке роутера, и агент
// из своей папки ответить в чат не мог. Сквозная проверка — tests/test-chat-router-isolation.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { chatRouterEndpoint } from "../console-core/platform/endpoint.mjs";

function withDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "ep-"));
  return Promise.resolve(run(dir)).finally(() => removeTestDir(dir));
}

test("Windows — именованный канал, свой на каждый запуск; регистр папки не важен", () => {
  const a = chatRouterEndpoint("C:\\Agents\\A", { platform: "win32" });
  const b = chatRouterEndpoint("c:\\agents\\a", { platform: "win32" });
  assert.match(a, /^\\\\\.\\pipe\\agent-console-chat-router-[0-9a-f]{24}-[0-9a-f]{12}$/);
  assert.notEqual(a, b);
  if (process.platform === "win32") assert.equal(a.slice(0, -12), b.slice(0, -12));
});

test("Linux и macOS — полный путь в закрытой папке; удаляются только сокеты того же каталога", () => withDir((dir) => {
  for (const platform of ["linux", "darwin"]) {
    const secured = [];
    const options = { platform, runDir: dir, secureDir: (d) => secured.push(d) };
    const old = chatRouterEndpoint("/home/me/Agent", options);
    const other = chatRouterEndpoint("/home/me/agent", options);
    const keep = [other, join(dir, "0123456789abcdef.1234"), join(dir, "t-1234")];
    for (const file of [old, ...keep]) writeFileSync(file, "");
    const next = chatRouterEndpoint("/home/me/Agent", options);
    assert.deepEqual(secured, [dir, dir, dir], "папка закрывается до работы с сокетом");
    assert.ok(next.startsWith(dir) && next !== old && !next.includes("pipe"));
    const left = readdirSync(dir);
    assert.equal(left.length, keep.length, "чужие сокеты и владения на месте, свой прежний удалён");
    assert.ok(!left.some((name) => old.endsWith(name)));
    for (const name of left) rmSync(join(dir, name));
  }
}));

test("слишком длинный путь — понятная ошибка, а не обрезанный адрес", () => {
  assert.throws(() => chatRouterEndpoint("/x", { platform: "linux", runDir: `/${"д".repeat(60)}`, secureDir: () => assert.fail("до создания папки") }), /слишком длинный путь сокета/);
});

test("клиент с другой рабочей папкой подключается", () => withDir(async (dir) => {
  const runDir = join(dir, "run");
  const cwd = join(dir, "cwd");
  mkdirSync(cwd);
  // Короткий путь: временная папка macOS почти исчерпывает предел адреса сокета.
  const address = chatRouterEndpoint(dir, process.platform === "darwin" ? {} : { runDir });
  if (process.platform === "linux") assert.equal(statSync(runDir).mode & 0o777, 0o700);
  const server = createServer((socket) => socket.end("ok"));
  await new Promise((done, fail) => { server.once("error", fail); server.listen(address, done); });
  try {
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, ["-e", "require('net').connect(process.argv[1]).on('data', (d) => process.stdout.write(d)).on('error', (e) => { console.error(e.code); process.exit(1) })", address], { cwd, windowsHide: true });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    assert.equal(await new Promise((done) => child.once("close", done)), 0);
    assert.equal(out, "ok");
  } finally { await new Promise((done) => server.close(done)); }
}));

test("имена каналов Windows не собираются мимо общего модуля", () => {
  const root = new URL("..", import.meta.url);
  const files = execFileSync("git", ["ls-files", "-z", "*.mjs"], { windowsHide: true, cwd: root, encoding: "utf8" }).split("\0").filter((f) => f && !f.startsWith("tests/"));
  const found = files.filter((file) => /pipe\\\\agent-console/.test(readFileSync(new URL(file, root), "utf8")));
  assert.deepEqual(found.filter((f) => f !== "console-core/platform/endpoint.mjs"), ["codex-bridge/bridge-instance-lease.mjs"], "владение моста — только ветка Windows");
});
