// Команды панели чатам (console-core/chat-controls.mjs) — общий приём у роутера чатов и моста
// Codex: порядок, неизвестное и битое, команда не исполняется дважды и не теряется, а папка,
// где ничего нового, не перечитывается. Часы — подставные.
import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createChatControls } from "../console-core/chat-controls.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

function stand(t) {
  const root = mkdtempSync(join(tmpdir(), "chat-controls-"));
  t.after(() => removeTestDir(root));
  const dirOf = (key) => join(root, key, "control");
  const clock = { now: Date.now() };
  const logs = [];
  const controls = createChatControls({ dirOf, log: (line) => logs.push(line), recheckMs: 30_000, now: () => clock.now });
  const put = (key, name, body) => { mkdirSync(dirOf(key), { recursive: true }); writeFileSync(join(dirOf(key), name), typeof body === "string" ? body : JSON.stringify(body)); };
  const take = (...keys) => controls.take(keys).map((c) => `${c.key} ${c.action}`);
  return { dirOf, clock, logs, controls, put, take };
}

/** На время run вызов fs[name] с путём, где есть part, идёт через replace; возвращает число таких вызовов. */
function intercept(name, part, replace, run) {
  const real = fs[name];
  let count = 0;
  fs[name] = (path, ...rest) => {
    if (!String(path).includes(part)) return real(path, ...rest);
    count += 1;
    return replace ? replace() : real(path, ...rest);
  };
  syncBuiltinESMExports();
  try { run(); } finally { fs[name] = real; syncBuiltinESMExports(); }
  return count;
}

test("команды забираются по порядку и удаляются; неизвестная и битая — в журнал, не исполняются", (t) => {
  const s = stand(t);
  s.put("dm-1", "0002-b.json", { action: "reset-context", at: "x" });
  s.put("dm-1", "0001-a.json", { action: "stop", at: "x" });
  s.put("dm-1", "0003-c.json", { action: "format-disk" });
  s.put("dm-1", "0004-d.json", "{битый");
  s.put("grp-2", "0001-a.json", { action: "resume-loop" });
  assert.deepEqual(s.controls.take(["dm-1", "dm-404", "grp-2"]), [
    { key: "dm-1", action: "stop", at: "x" }, { key: "dm-1", action: "reset-context", at: "x" }, { key: "grp-2", action: "resume-loop", at: null },
  ]);
  assert.deepEqual(readdirSync(s.dirOf("dm-1")), []);
  assert.equal(s.logs.length, 2);
  assert.deepEqual(s.take("dm-1", "grp-2"), [], "второй раз не отдаётся");
});

test("пустая папка не перечитывается, новая команда видна сразу, а не сменившая времени папки — при сверке", (t) => {
  const s = stand(t);
  mkdirSync(s.dirOf("dm-1"), { recursive: true });
  s.clock.now += 10_000; // папка изменилась давно
  assert.deepEqual(s.take("dm-1"), []);
  assert.equal(intercept("readdirSync", "control", null, () => { for (let i = 0; i < 5; i++) assert.deepEqual(s.take("dm-1"), []); }), 0, "папка не читается");

  const before = statSync(s.dirOf("dm-1"));
  s.put("dm-1", "1.json", { action: "restart" });
  utimesSync(s.dirOf("dm-1"), before.atime, new Date(before.mtimeMs + 1000));
  assert.deepEqual(s.take("dm-1"), ["dm-1 restart"]);

  assert.deepEqual(s.take("dm-1"), []);
  s.clock.now += 10_000;
  assert.deepEqual(s.take("dm-1"), []);
  const quiet = statSync(s.dirOf("dm-1"));
  s.put("dm-1", "2.json", { action: "stop" });
  utimesSync(s.dirOf("dm-1"), quiet.atime, quiet.mtime);
  // Диск мог округлить время: тогда команда видна сразу, иначе — не позже сверки.
  const seen = s.take("dm-1");
  s.clock.now += 30_000;
  assert.deepEqual([...seen, ...s.take("dm-1")], ["dm-1 stop"]);
});

test("команда, легшая в ту же секунду сразу после чтения, не ждёт сверки", (t) => {
  const s = stand(t);
  mkdirSync(s.dirOf("dm-1"), { recursive: true });
  const stamp = new Date(Math.floor(Date.now() / 1000) * 1000);
  s.clock.now = stamp.getTime() + 500;
  utimesSync(s.dirOf("dm-1"), stamp, stamp);
  assert.deepEqual(s.take("dm-1"), []);
  s.put("dm-1", "1.json", { action: "stop" });
  utimesSync(s.dirOf("dm-1"), stamp, stamp); // часы диска с точностью до секунды
  assert.deepEqual(s.take("dm-1"), ["dm-1 stop"]);
});

test("занятый файл ждёт следующего обхода и не держит остальных; о беде сказано один раз", (t) => {
  const s = stand(t);
  const busy = () => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); };
  // Не удаляется — не исполняется: иначе та же команда исполнялась бы каждый обход.
  s.put("dm-1", "0.json", { action: "reset-context" });
  intercept("rmSync", "0.json", busy, () => assert.deepEqual(s.take("dm-1"), []));
  assert.deepEqual(s.take("dm-1"), ["dm-1 reset-context"]);
  assert.equal(s.logs.length, 1);

  s.put("dm-1", "1.json", { action: "stop" });
  s.put("dm-1", "2.json", { action: "restart" });
  s.clock.now += 10_000; // папка «изменилась давно», но занятый файл в ней остался — её читают снова
  intercept("readFileSync", "1.json", busy, () => {
    assert.deepEqual(s.take("dm-1"), ["dm-1 restart"]);
    assert.deepEqual(s.take("dm-1"), []);
  });
  assert.equal(s.logs.length, 2);
  assert.deepEqual(s.take("dm-1"), ["dm-1 stop"], "освободился — исполняется");
});
