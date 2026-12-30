// Межпроцессные замки и кратковременные отказы Windows. Имя, которое другой процесс
// только что удалил, миг остаётся «ожидающим удаления», и обращение к нему даёт
// EPERM/EBUSY/EACCES, а не EEXIST. Это занятость, а не сбой: ждать в пределах срока.
// 30.11.2026 на раннере GitHub один из 16 процессов так упал на mkdir «.lock.reaper».
// Отказ подставляется в нужный вызов файловой системы — без надежды поймать гонку.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TelegramFileReceiptStore, TelegramReceiptLockTimeoutError } from "../codex-bridge/telegram-receipt-store.mjs";
import { beginEnrollment, confirmEnrollment } from "../console-core/guard.mjs";
import { withStoreLock } from "../console-core/timers.mjs";

const skip = process.platform !== "win32" && "такие отказы бывают только на Windows";
const STORE = "telegram-file-receipts.json";

/** Первые times подходящих вызовов target[name] отказывают; возвращает число отказов. */
async function withFault(target, name, matches, run, { times = 1, code = "EPERM" } = {}) {
  const original = target[name];
  let fired = 0;
  const fail = () => Object.assign(new Error(`${code}: подставленный отказ ${name}`), { code });
  target[name] = function faulty(...args) {
    if (fired < times && matches(...args.map(String))) {
      fired += 1;
      if (target === fs.promises) return Promise.reject(fail());
      throw fail();
    }
    return original.apply(this, args);
  };
  syncBuiltinESMExports();
  try { await run(); }
  finally { target[name] = original; syncBuiltinESMExports(); }
  return fired;
}

async function inTemp(run) {
  const dir = mkdtempSync(join(tmpdir(), "lock-transient-"));
  try { await run(dir); } finally { removeTestDir(dir); }
}

const isLock = (path) => path.endsWith(`${STORE}.lock`);
const openStore = (dir, extra = {}) => TelegramFileReceiptStore.open(dir, { lockTimeoutMs: 2000, lockPollMs: 2, ...extra });

test("журнал отправок: отказ при захвате и при освобождении замка — повтор, замок не остаётся", { skip }, async () => {
  for (const code of ["EPERM", "EBUSY", "EACCES"]) {
    await inTemp(async (dir) => {
      const fired = await withFault(fs.promises, "link", (_from, to) => isLock(to), () => openStore(dir), { code });
      assert.equal(fired, 1);
      assert.ok(!existsSync(join(dir, `${STORE}.lock`)));
    });
  }
  // У свободного замка первое чтение владельца — при освобождении.
  await inTemp(async (dir) => {
    assert.equal(await withFault(fs.promises, "readFile", isLock, () => openStore(dir)), 1);
    assert.ok(!existsSync(join(dir, `${STORE}.lock`)), "живой процесс отдал замок");
  });
});

test("журнал отправок: отказ на каждом шаге снятия брошенного замка — повтор", { skip }, async () => {
  const steps = [
    ["mkdir", (path) => path.endsWith(".lock.reaper")],
    ["readFile", isLock],
    ["rename", (from) => isLock(from)],
  ];
  for (const [name, matches] of steps) {
    await inTemp(async (dir) => {
      const lock = join(dir, `${STORE}.lock`);
      writeFileSync(lock, JSON.stringify({ version: 1, pid: 424243, token: "dead", createdAt: new Date().toISOString() }));
      const fired = await withFault(fs.promises, name, matches, () => openStore(dir, { isProcessAlive: () => false }));
      assert.equal(fired, 1, name);
      assert.ok(!existsSync(lock) && !existsSync(`${lock}.reaper`), name);
    });
  }
});

test("журнал отправок: постоянный отказ — ошибка по сроку с причиной, а не вечное ожидание", { skip }, async () => {
  await inTemp(async (dir) => {
    await withFault(fs.promises, "link", (_from, to) => isLock(to), () => assert.rejects(
      openStore(dir, { lockTimeoutMs: 60 }),
      (error) => error instanceof TelegramReceiptLockTimeoutError && error.cause?.code === "EPERM",
    ), { times: Infinity });
  });
});

test("таймеры: кратковременный отказ — повтор, постоянный — «занято» по сроку", { skip, timeout: 20_000 }, async () => {
  await inTemp(async (dir) => {
    const env = { AGENT_CONSOLE_HOME: dir };
    const isStoreLock = (path) => path.endsWith("store.lock");
    let ran = 0;
    assert.equal(await withFault(fs, "openSync", isStoreLock, () => withStoreLock(env, () => { ran += 1; })), 1);
    assert.equal(ran, 1);
    // Постоянный отказ отсчитан числом вызовов: вечный цикл дошёл бы до конца запаса.
    const fired = await withFault(fs, "openSync", isStoreLock, () => {
      assert.throws(() => withStoreLock(env, () => {}, { timeoutMs: 100 }), { key: "timer.error.store_busy" });
    }, { times: 5000 });
    assert.ok(fired < 50, `между попытками должна быть пауза, попыток: ${fired}`);
  });
});

test("второй фактор: кратковременный отказ замка — повтор", { skip, timeout: 60_000 }, async () => {
  await inTemp(async (dir) => {
    const env = { ...process.env, AGENT_CONSOLE_HOME: dir };
    const now = Date.UTC(2026, 10, 30);
    beginEnrollment(env, { ownerUserId: "1001", account: "test", now });
    // Неверный код — ответ ПОСЛЕ захвата замка: до него дошли, а не упали на EPERM.
    const fired = await withFault(fs, "openSync", (path, flag) => flag === "wx" && path.startsWith(join(dir, "security")),
      () => { assert.throws(() => confirmEnrollment(env, "000000", now), (error) => error.code !== "EPERM" && /неверный код/.test(error.message)); });
    assert.equal(fired, 1);
  });
});
