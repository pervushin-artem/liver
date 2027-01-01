// Общий файловый замок (console-core/file-lock.mjs) и замок 2FA на нём: брошенный снимается
// строго один раз, чужой не снимается никогда, файлы замков прежней версии понятны. Гонка —
// на подменах: проверка «жив ли владелец» зовётся между «счёл брошенным» и «снял», и в этот
// миг вперёд пропускается второй ждущий.
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { tryFileLock, withFileLock } from "../console-core/file-lock.mjs";
import { withLock } from "../console-core/guard-store.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const DEAD = 424243;
const alive = (pid) => pid !== DEAD;

function inTemp(run) {
  const dir = mkdtempSync(join(tmpdir(), "file-lock-"));
  try { run(dir, join(dir, "x.lock")); } finally { removeTestDir(dir); }
}
/** Файл замка, оставленный ageMs назад. */
function leave(lock, text, ageMs) {
  writeFileSync(lock, text);
  const at = new Date(Date.now() - ageMs);
  utimesSync(lock, at, at);
}
const abandoned = (token = "old") => JSON.stringify({ pid: DEAD, token });
const tokenOf = (lock) => JSON.parse(readFileSync(lock, "utf8")).token;

/**
 * Второй ждущий: пока первый (тот, кто зовёт alive) решает о брошенном замке, этот снимает его и
 * берёт свой. Держит, пока первый не увидит уже его замок, и тогда отпускает.
 */
function rival(lock, rules) {
  const seen = { holding: false, release: null };
  seen.alive = (pid) => {
    if (pid === DEAD && !seen.release) {
      seen.release = tryFileLock(lock, { ...rules, alive });
      assert.ok(seen.release, "второй ждущий взял брошенный замок");
      seen.holding = true;
    } else if (pid === process.pid && seen.holding) {
      seen.release();
      seen.holding = false;
      seen.waited = true;
    }
    return alive(pid);
  };
  return seen;
}

test("двое сочли замок брошенным: опоздавший не уносит свежий замок, внутри всегда один", () => inTemp((dir, lock) => {
  leave(lock, abandoned(), 5000);
  const other = rival(lock, { staleMs: 60_000 });
  let entered = 0;
  withFileLock(lock, () => { entered += 1; assert.equal(other.holding, false, "второй ещё внутри"); }, { staleMs: 60_000, alive: other.alive });
  assert.equal(entered, 1);
  assert.equal(other.waited, true, "первый увидел свежий замок и ждал");
  assert.deepEqual(readdirSync(dir), [], "ни замка, ни замка на замок");
}));

test("замок 2FA: то же — двое ждущих после упавшего владельца внутрь вместе не входят", () => inTemp((dir) => {
  const env = { AGENT_CONSOLE_HOME: dir };
  withLock(env, () => {});
  const lock = join(dir, "security", "guard.lock");
  leave(lock, abandoned(), 5000);
  const other = rival(lock, { staleMs: 10_000 });
  let entered = 0;
  withLock(env, () => { entered += 1; assert.equal(other.holding, false, "второй ещё внутри"); }, { alive: other.alive });
  assert.equal(entered, 1);
  assert.equal(other.waited, true);
  assert.equal(existsSync(lock), false);
}));

test("замок 2FA снимает только свой: перехваченный чужой остаётся", () => inTemp((dir) => {
  const env = { AGENT_CONSOLE_HOME: dir };
  const lock = join(dir, "security", "guard.lock");
  withLock(env, () => { assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, process.pid); writeFileSync(lock, abandoned("чужой")); });
  assert.equal(tokenOf(lock), "чужой");
}));

test("замок прежней версии — пустой файл: свежий занят, старый снимается по возрасту", () => inTemp((dir, lock) => {
  leave(lock, "", 1000);
  assert.equal(tryFileLock(lock, { staleMs: 10_000, alive }), null);
  assert.ok(existsSync(lock), "свежий не тронут");
  leave(lock, "", 11_000);
  const release = tryFileLock(lock, { staleMs: 10_000, alive });
  assert.ok(release);
  release();
  assert.deepEqual(readdirSync(dir), []);
}));

test("живой владелец: занят до срока, по возрасту — снимается; без срока ждать — ошибка busy", () => inTemp((dir, lock) => {
  leave(lock, JSON.stringify({ pid: process.pid, token: "live" }), 5000);
  assert.throws(() => withFileLock(lock, () => assert.fail("вошёл в занятый"), { timeoutMs: 0, staleMs: 60_000, alive, busy: () => new Error("занято") }), /занято/);
  assert.equal(tokenOf(lock), "live");
  assert.equal(withFileLock(lock, () => "вошёл", { staleMs: 1000, alive }), "вошёл");
}));

test("снимавший упал посреди дела: его замок на замок снимается тем же порядком", () => inTemp((dir, lock) => {
  leave(lock, abandoned(), 5000);
  leave(`${lock}.break-old`, abandoned("breaker"), 5000);
  assert.equal(withFileLock(lock, () => "вошёл", { staleMs: 60_000, alive }), "вошёл");
  assert.deepEqual(readdirSync(dir), []);
}));

test("замок сейчас снимает живой процесс: ждущий не вмешивается, долго державший владелец — тоже", () => inTemp((dir, lock) => {
  leave(lock, abandoned(), 5000);
  writeFileSync(`${lock}.break-old`, JSON.stringify({ pid: process.pid, token: "breaker" }));
  assert.equal(tryFileLock(lock, { staleMs: 60_000, alive }), null);
  assert.equal(tokenOf(lock), "old");

  const own = join(dir, "own.lock");
  const release = tryFileLock(own, { staleMs: 10_000, alive });
  const token = tokenOf(own);
  leave(own, readFileSync(own, "utf8"), 20_000);
  writeFileSync(`${own}.break-${token}`, JSON.stringify({ pid: process.pid, token: "breaker" }));
  release();
  assert.equal(tokenOf(own), token, "снимает тот, кто взял замок на замок: иначе он унёс бы уже следующий");
}));

test("жетон не записался (нет места): пустой замок не остаётся, ошибка — наружу", () => inTemp((dir, lock) => {
  const original = fs.writeFileSync;
  fs.writeFileSync = () => { throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); };
  syncBuiltinESMExports();
  try { assert.throws(() => tryFileLock(lock, { staleMs: 1000 }), /ENOSPC/); } finally { fs.writeFileSync = original; syncBuiltinESMExports(); }
  assert.deepEqual(readdirSync(dir), []);
}));

test("жетон в имени замка на замок очищен: путь не выходит из папки", () => inTemp((dir) => {
  mkdirSync(join(dir, "in"));
  const lock = join(dir, "in", "x.lock");
  leave(lock, abandoned("../../наружу"), 5000);
  assert.equal(withFileLock(lock, () => "вошёл", { staleMs: 60_000, alive }), "вошёл");
  assert.deepEqual([readdirSync(dir), readdirSync(join(dir, "in"))], [["in"], []]);
}));
