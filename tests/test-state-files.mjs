// Файлы состояния, которые пишутся поверх прочитанного (docs/ЭТАЛОН-КОДА.md, п. 8): состояние и
// «свои» номера чата роутера, настройка сервера моделей (установка и DeepSeek), пометки
// расписаний. Испорченный файл откладывается рядом (<имя>.corrupt-<время>) и не теряется; файл,
// который сейчас не читается (на Windows его держит антивирус: EBUSY), не перезаписывается.
//
// «Не читается» подставляется в node:fs на время проверки (syncBuiltinESMExports): так одинаково
// на всех системах, а занять файл по-настоящему на Linux и macOS нечем. Подмена бьёт и по
// прежнему коду — тот читал тем же readFileSync, — и проверки «не перезаписан», «отложен рядом»
// и «пауза петли держится» на нём красные.
import test from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { createChatStore } from "../claude-router/chat-store.mjs";
import { createLoopGuard } from "../claude-router/loop-guard.mjs";
import { disableDeepseek } from "../console-core/deepseek.mjs";
import { readJsonState } from "../console-core/fsutil.mjs";
import { writeServerConfig } from "../console-core/model-install-base.mjs";
import { configFile } from "../console-core/model-server/index.mjs";
import { originFile, readScheduleOrigins, recordScheduleOrigin } from "../console-core/schedule-origin.mjs";

// Сам тест читает мимо подмены: проверить, что лежит на диске, пока «занято».
const realRead = fs.readFileSync;
const readFileSync = (path, encoding) => realRead(path, encoding);

function withDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "state-files-"));
  try { return run(dir); } finally { removeTestDir(dir); }
}

/** На время run вызов fs[name] с путём из locked отказывает с code; calls — сколько было попыток. */
function whileFailing(name, code, locked, run) {
  const targets = new Set(locked.map((p) => resolve(p)));
  const original = fs[name];
  const calls = { count: 0 };
  fs[name] = function patched(...args) {
    if (args.some((a) => typeof a === "string" && targets.has(resolve(a)))) {
      calls.count++;
      throw Object.assign(new Error(`${code}: operation not permitted, ${name} '${args[0]}'`), { code, errno: -4082, syscall: name });
    }
    return original.apply(this, args);
  };
  syncBuiltinESMExports();
  try { return run(calls); } finally {
    fs[name] = original;
    syncBuiltinESMExports();
  }
}
/** Файл не читается (держит антивирус). */
const whileLocked = (locked, run) => whileFailing("readFileSync", "EBUSY", locked, run);

const asideOf = (path) => readdirSync(join(path, "..")).filter((n) => n.startsWith(`${path.split(/[\\/]/).pop()}.corrupt-`));
const json = (path) => JSON.parse(readFileSync(path, "utf8"));

test("readJsonState: занятый файл перечитывается коротко, потом исключение; освободился — читается", () => withDir((dir) => {
  const file = join(dir, "s.json");
  writeFileSync(file, '{"a":1}');
  whileLocked([file], (reads) => {
    const started = Date.now();
    assert.throws(() => readJsonState(file, { onCorrupt: () => assert.fail("занят — не испорчен") }), { code: "EBUSY" });
    assert.equal(reads.count, 3, "три попытки");
    assert.ok(Date.now() - started < 2000, "повтор короткий");
  });
  assert.deepEqual(readJsonState(file), { a: 1 });
  assert.deepEqual(asideOf(file), [], "занятый не откладывается");
}));

test("состояние чата роутера: испорченное отложено рядом, занятое не перезаписано, правка ложится позже", () => withDir((dir) => {
  const told = [];
  const store = createChatStore({ stateDir: join(dir, "s"), consoleHome: join(dir, "c"), agentId: "a", onProblem: (text) => told.push(text), retryMs: 0 });
  store.ensure("dm-1");
  const file = store.paths("dm-1").state;

  writeFileSync(file, "{не json", "utf8");
  store.patchState("dm-1", { live: true });
  const aside = asideOf(file);
  assert.equal(aside.length, 1, "испорченный отложен рядом");
  assert.equal(readFileSync(join(file, "..", aside[0]), "utf8"), "{не json", "содержимое цело");
  assert.equal(json(file).live, true, "начато с чистого");
  assert.equal(told.length, 1, "сказано один раз");

  writeFileSync(file, JSON.stringify({ keep: "x", loopPaused: true }));
  told.length = 0;
  whileLocked([file], () => {
    assert.doesNotThrow(() => store.patchState("dm-1", { pid: 7 }));
    assert.doesNotThrow(() => store.patchState("dm-1", { live: false }));
    assert.deepEqual(json(file), { keep: "x", loopPaused: true }, "занятый не перезаписан");
    assert.equal(told.length, 1, "о занятом — одна строка на серию");
    assert.equal(store.readState("dm-1").pid, 7, "правка видна из памяти");
  });
  const next = store.patchState("dm-1", { started: true });
  const disk = json(file);
  assert.deepEqual({ keep: disk.keep, loopPaused: disk.loopPaused, pid: disk.pid, live: disk.live, started: disk.started },
    { keep: "x", loopPaused: true, pid: 7, live: false, started: true }, "ждавшая правка легла вместе с новой, прочее цело");
  assert.equal(next.pid, 7);
  assert.equal(told.length, 2, "восстановление — тоже одна строка");
  assert.equal(asideOf(file).length, 1, "занятый не откладывался");
}));

test("«свои» номера чата: испорченные отложены рядом, занятые не перезаписаны и видны из памяти", () => withDir((dir) => {
  const told = [];
  const store = createChatStore({ stateDir: join(dir, "s"), consoleHome: join(dir, "c"), agentId: "a", onProblem: (text) => told.push(text), retryMs: 0 });
  store.ensure("dm-1");
  const file = store.paths("dm-1").owned;

  writeFileSync(file, "{битый", "utf8");
  store.addOwned("dm-1", { messages: [5] });
  assert.equal(asideOf(file).length, 1, "испорченный отложен рядом");
  assert.deepEqual(json(file).messages, ["5"]);
  assert.equal(told.length, 1);

  writeFileSync(file, JSON.stringify({ messages: ["1"], files: [{ file_id: "f1" }] }));
  whileLocked([file], () => {
    assert.doesNotThrow(() => store.addOwned("dm-1", { messages: [2], files: [{ file_id: "f2" }] }));
    assert.deepEqual(json(file), { messages: ["1"], files: [{ file_id: "f1" }] }, "занятый не перезаписан");
    assert.ok(store.owned("dm-1").messages.includes("2"), "только что отправленное — своё и сейчас");
  });
  store.addOwned("dm-1", { messages: [3] });
  assert.deepEqual(json(file), { messages: ["1", "2", "3"], files: [{ file_id: "f1" }, { file_id: "f2" }] }, "ждавшие номера легли, прежние целы");
}));

test("состояние чата под замком: пауза петли держится, повтор записи не чаще retryMs", () => withDir((dir) => {
  const told = [];
  const store = createChatStore({ stateDir: join(dir, "s"), consoleHome: join(dir, "c"), agentId: "a", onProblem: (text) => told.push(text), retryMs: 60_000 });
  const guard = createLoopGuard({ store });
  store.patchState("grp-1", { loopPaused: true, botStreak: 6 });
  const file = store.paths("grp-1").state;
  whileLocked([file], (reads) => {
    assert.equal(guard.admit("grp-1", { fromBot: true }), false, "пауза из последнего прочитанного, а не пустое");
    assert.equal(guard.paused("grp-1"), true);
    store.patchState("grp-1", { live: true });
    const before = reads.count;
    store.patchState("grp-1", { live: false });
    store.patchState("grp-1", { pid: 3 });
    assert.equal(reads.count - before, 0, "в беде файл не перечитывается на каждой правке");
    assert.equal(store.readState("grp-1").pid, 3);
  });
  assert.equal(told.length, 1);
  assert.equal(json(file).loopPaused, true, "на диске пауза цела");
}));

test("состояние чата: запись не удалась (переименование отказало) — правка в памяти, ложится позже", () => withDir((dir) => {
  const told = [];
  const store = createChatStore({ stateDir: join(dir, "s"), consoleHome: join(dir, "c"), agentId: "a", onProblem: (text) => told.push(text), retryMs: 0 });
  store.patchState("dm-1", { keep: 1 });
  const file = store.paths("dm-1").state;
  whileFailing("renameSync", "EINVAL", [file], () => {
    assert.doesNotThrow(() => store.patchState("dm-1", { a: 2 }));
    assert.equal(json(file).a, undefined);
    assert.equal(store.readState("dm-1").a, 2);
  });
  store.patchState("dm-1", { b: 3 });
  assert.deepEqual([json(file).keep, json(file).a, json(file).b], [1, 2, 3]);
  assert.equal(told.length, 2, "сбой и восстановление — по строке");
}));

const MODEL = { id: "m", file: "m.gguf", sha256: "a".repeat(64), template: "model", contextSize: 4096 };

test("настройка сервера моделей: испорченная отложена рядом, занятая не перезаписана (установка и DeepSeek)", () => withDir((dir) => {
  const env = { ...process.env, AGENT_CONSOLE_HOME: join(dir, "panel") };
  const file = configFile(env);
  mkdirSync(join(file, ".."), { recursive: true });

  writeFileSync(file, "{испорчено", "utf8");
  assert.equal(writeServerConfig(env, { engine: "e1", model: MODEL, enable: true }), true);
  const aside = asideOf(file);
  assert.equal(aside.length, 1, "испорченная отложена рядом");
  assert.equal(readFileSync(join(file, "..", aside[0]), "utf8"), "{испорчено");
  assert.equal(json(file).model, "m.gguf");
  assert.ok(existsSync(join(file, "..", "daemon.log")), "строка в журнале демона");

  const before = readFileSync(file, "utf8");
  whileLocked([file], () => {
    assert.throws(() => writeServerConfig(env, { engine: "e2", model: MODEL, enable: true }), { kind: "config_unreadable" });
    assert.throws(() => disableDeepseek({ env }), { kind: "config_unreadable" });
  });
  assert.equal(readFileSync(file, "utf8"), before, "занятая не перезаписана");

  writeFileSync(file, "[1]", "utf8");
  disableDeepseek({ env });
  assert.equal(asideOf(file).length, 2, "не объект — тоже отложено, а не стёрто");
  assert.equal(json(file).deepseek.enabled, false);
}));

test("пометки расписаний: испорченный список отложен рядом, занятый не перезаписан", () => withDir((dir) => {
  const file = originFile(dir);
  const told = [];
  writeFileSync(file, "{x", "utf8");
  recordScheduleOrigin(dir, { id: "t1", note: "n1", onProblem: (text) => told.push(text) });
  assert.equal(asideOf(file).length, 1);
  assert.equal(told.length, 1);
  assert.deepEqual(readScheduleOrigins(dir).map((e) => e.id), ["t1"]);

  const before = readFileSync(file, "utf8");
  whileLocked([file], () => {
    assert.throws(() => recordScheduleOrigin(dir, { id: "t2", note: "n2", onProblem: (text) => told.push(text) }), { code: "EBUSY" });
  });
  assert.equal(readFileSync(file, "utf8"), before, "занятый не перезаписан");
  assert.equal(told.length, 1);
}));
