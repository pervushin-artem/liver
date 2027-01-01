// Общие помощники (H1, H2 аудита): четыре смысла чтения JSON из console-core/fsutil.mjs и
// pidAlive из console-core/platform/processes.mjs — на настоящих файлах и процессах.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readJsonOptional, readJsonOrDefault, readJsonRequired, readJsonState } from "../console-core/fsutil.mjs";
import { pidAlive } from "../console-core/platform/processes.mjs";

function withDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "read-json-"));
  try {
    const files = {
      good: join(dir, "good.json"),
      bom: join(dir, "bom.json"),
      broken: join(dir, "broken.json"),
      missing: join(dir, "missing.json"),
      folder: join(dir, "folder.json"),
    };
    writeFileSync(files.good, '{"a":1}\n', "utf8");
    writeFileSync(files.bom, '\uFEFF{"a":2}', "utf8");
    writeFileSync(files.broken, "{не json", "utf8");
    mkdirSync(files.folder); // читать каталог как файл нельзя ни на одной системе
    return run(files, dir);
  } finally {
    removeTestDir(dir);
  }
}

test("readJsonRequired: нет файла, не читается или испорчен — исключение; BOM снимается", () => withDir((f) => {
  assert.deepEqual(readJsonRequired(f.good), { a: 1 });
  assert.deepEqual(readJsonRequired(f.bom), { a: 2 });
  assert.throws(() => readJsonRequired(f.missing), { code: "ENOENT" });
  assert.throws(() => readJsonRequired(f.broken), SyntaxError);
  assert.throws(() => readJsonRequired(f.folder));
}));

test("readJsonOptional: нет файла — null; не читается или испорчен — исключение", () => withDir((f) => {
  assert.deepEqual(readJsonOptional(f.good), { a: 1 });
  assert.deepEqual(readJsonOptional(f.bom), { a: 2 });
  assert.equal(readJsonOptional(f.missing), null);
  assert.throws(() => readJsonOptional(f.broken), SyntaxError);
  assert.throws(() => readJsonOptional(f.folder), (error) => error.code !== "ENOENT");
}));

test("readJsonOrDefault: нет, не читается или испорчен — запасное значение; файл не трогается", () => withDir((f, dir) => {
  assert.deepEqual(readJsonOrDefault(f.good), { a: 1 });
  assert.deepEqual(readJsonOrDefault(f.bom, {}), { a: 2 });
  assert.equal(readJsonOrDefault(f.missing), null);
  assert.deepEqual(readJsonOrDefault(f.missing, {}), {});
  assert.deepEqual(readJsonOrDefault(f.broken, { x: 1 }), { x: 1 });
  assert.equal(readJsonOrDefault(f.folder), null);
  assert.ok(existsSync(f.broken) && !readdirSync(dir).some((n) => n.includes(".corrupt-")), "испорченный не отложен");
}));

test("readJsonState: испорчен дважды в одну миллисекунду — оба отложенных целы", () => withDir((f) => {
  const now = () => new Date(Date.UTC(2026, 11, 1));
  const kept = [];
  for (const text of ["{первый", "{второй"]) {
    writeFileSync(f.broken, text);
    readJsonState(f.broken, { now, onCorrupt: ({ aside }) => kept.push(aside) });
  }
  assert.deepEqual(kept.map((path) => readFileSync(path, "utf8")), ["{первый", "{второй"]);
}));

test("readJsonState: испорченный откладывается рядом, а прочие смыслы — нет", () => withDir((f, dir) => {
  const told = [];
  assert.equal(readJsonState(f.broken, { onCorrupt: (info) => told.push(info) }), null);
  assert.equal(told.length, 1);
  assert.ok(!existsSync(f.broken) && existsSync(told[0].aside));
  assert.equal(readJsonState(f.missing), null);
  assert.deepEqual(readJsonState(f.bom), { a: 2 });
  assert.throws(() => readJsonState(f.folder));
  assert.equal(readdirSync(dir).filter((n) => n.includes(".corrupt-")).length, 1);
}));

test("pidAlive: свой и живой процесс — да, вышедший — нет; не номер — нет", async () => {
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(String(process.pid)), true, "номер строкой из файла");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  const exited = new Promise((done) => child.once("exit", done));
  await new Promise((done, fail) => { child.once("spawn", done); child.once("error", fail); });
  try {
    assert.equal(pidAlive(child.pid), true);
  } finally { child.kill("SIGKILL"); await exited; }
  let gone = false;
  for (let i = 0; i < 50 && !gone; i++) { gone = !pidAlive(child.pid); if (!gone) await new Promise((r) => setTimeout(r, 100)); }
  assert.ok(gone, "вышедший — не жив");
  // kill(0) и kill(-1) — сигнал своей группе или всем: ответ «жив» был бы ложным.
  for (const bad of [0, -1, "0", "-1", 1.5, "12abc", "", null, undefined, true, {}, 2 ** 31, Number.NaN]) assert.equal(pidAlive(bad), false, String(bad));
});

test("pidAlive: EPERM — жив (процесс чужой), мёртв только ESRCH", (t) => {
  const kill = t.mock.method(process, "kill", () => { throw Object.assign(new Error("perm"), { code: "EPERM" }); });
  assert.equal(pidAlive(4242), true);
  kill.mock.mockImplementation(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
  assert.equal(pidAlive(4242), false);
  kill.mock.mockImplementation(() => { throw Object.assign(new Error("odd"), { code: "EINVAL" }); });
  assert.equal(pidAlive(4242), true, "непонятный отказ — «может быть жив»: замок такого владельца не снимается");
  assert.deepEqual(kill.mock.calls.map((c) => c.arguments), [[4242, 0], [4242, 0], [4242, 0]]);
});
