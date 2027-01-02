// Persistent TelegramFileReply receipts: real filesystem, atomic rewrites,
// process-level locking and restart recovery. No Telegram/model calls are made.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  fingerprintTelegramEffect,
  fingerprintTelegramPayload,
  TelegramFileReceiptStore,
} from "../codex-bridge/telegram-receipt-store.mjs";
import {
  TelegramReceiptCollisionError,
  TelegramReceiptLockTimeoutError,
  TelegramReceiptStateError,
} from "../codex-bridge/telegram-receipt-common.mjs";
import { DEFAULT_LOCK_TIMEOUT_MS, LOCK_STALE_MS } from "../codex-bridge/telegram-receipt-lock.mjs";

let passed = 0;
let failed = 0;

function check(name, condition, details = "") {
  if (condition) {
    passed++;
    console.log(`  OK   ${name}`);
  } else {
    failed++;
    console.log(`  ПРОВАЛ ${name}${details ? `: ${details}` : ""}`);
  }
}

async function rejects(name, action, ErrorType, pattern = null) {
  try {
    await action();
    check(name, false, "ожидался отказ");
  } catch (error) {
    check(
      name,
      error instanceof ErrorType && (!pattern || pattern.test(String(error.message))),
      `${error?.name}: ${error?.message}`,
    );
  }
}

function reference(receipt) {
  return {
    chatId: receipt.chatId,
    idempotencyKey: receipt.idempotencyKey,
    payloadFingerprint: receipt.payloadFingerprint,
    reservationId: receipt.reservationId,
  };
}

function payload(canonicalPath, caption, shaCharacter) {
  return fingerprintTelegramPayload({
    canonicalPath,
    caption,
    fileSha256: shaCharacter.repeat(64),
  });
}

function effect(caption, shaCharacter) {
  return fingerprintTelegramEffect({
    caption,
    fileSha256: shaCharacter.repeat(64),
  });
}

function identity(chatId, idempotencyKey, payloadFingerprint, effectFingerprint) {
  return { chatId, idempotencyKey, payloadFingerprint, effectFingerprint };
}

const WORKER_DEADLINE_MS = 90_000;
const root = mkdtempSync(join(tmpdir(), "codex-telegram-receipts-"));
const file = join(root, "telegram-file-receipts.json");

try {
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 8, 3, 9, 0, tick++));
  const store = await TelegramFileReceiptStore.open(root, { now });
  const payloadA = payload("C:/outbox/article-a.png", "Обложка A", "a");
  const payloadACopy = payload("D:/renamed/copy-of-a.jpg", "Обложка A", "a");
  const effectA = effect("Обложка A", "a");

  console.log("Полный успешный lifecycle и effect-level replay:");
  const first = await store.reserve(identity("100", "cover:a:1", payloadA, effectA));
  check("новый ключ атомарно зарезервирован", first.acquired && first.receipt.state === "reserved");
  check("новая reservation сообщает matchedBy=null", first.matchedBy === null && first.sourceReceipt === null);
  const sending = await store.markSending(reference(first.receipt));
  check("sending сохранён до сетевого вызова", sending.state === "sending" && Boolean(sending.sendingAt));
  const sent = await store.markSent(reference(first.receipt), { telegramMessageId: 701 });
  check("sent хранит Telegram message_id", sent.state === "sent" && sent.telegramMessageId === 701);
  const replay = await store.reserve(identity("100", "cover:a:1", payloadA, effectA));
  check(
    "повтор exact key не получает право на отправку",
    !replay.acquired && replay.matchedBy === "idempotencyKey" && replay.receipt.telegramMessageId === 701,
  );

  const reopenedSent = await TelegramFileReceiptStore.open(root, { now });
  const durable = await reopenedSent.get({ chatId: "100", idempotencyKey: "cover:a:1" });
  check("sent receipt переживает restart", durable?.state === "sent" && durable.telegramMessageId === 701);
  const renamedReplay = await reopenedSent.reserve(identity(
    "100",
    "cover:a:renamed-copy",
    payloadACopy,
    effectA,
  ));
  check(
    "копия/переименование с новым key дедуплицируется по SHA+caption",
    !renamedReplay.acquired
      && renamedReplay.matchedBy === "effectFingerprint"
      && renamedReplay.receipt.state === "sent"
      && renamedReplay.receipt.telegramMessageId === 701
      && renamedReplay.sourceReceipt?.idempotencyKey === "cover:a:1",
  );
  const durableAlias = await TelegramFileReceiptStore.open(root, { now });
  const aliasOnDisk = await durableAlias.get({ chatId: "100", idempotencyKey: "cover:a:renamed-copy" });
  check(
    "sent effect alias переживает повторное открытие",
    aliasOnDisk?.state === "sent"
      && aliasOnDisk.telegramMessageId === 701
      && aliasOnDisk.deduplicatedFromIdempotencyKey === "cover:a:1",
  );
  await rejects(
    "durable alias нельзя переиспользовать для других байтов",
    () => durableAlias.reserve(identity(
      "100",
      "cover:a:renamed-copy",
      payload("D:/renamed/different.jpg", "Обложка A", "b"),
      effect("Обложка A", "b"),
    )),
    TelegramReceiptCollisionError,
    /different Telegram payload/,
  );

  console.log("Crash/restart между sending и ack:");
  const crashPayload = payload("C:/outbox/crash.png", "Crash", "b");
  const crashEffect = effect("Crash", "b");
  const crash = await durableAlias.reserve(identity(
    "100",
    "cover:crash:1",
    crashPayload,
    crashEffect,
  ));
  await durableAlias.markSending(reference(crash.receipt));
  const concurrentOpen = await TelegramFileReceiptStore.open(root, { now });
  check(
    "другой instance не объявляет sending живого PID упавшим",
    (await concurrentOpen.get({ chatId: "100", idempotencyKey: "cover:crash:1" }))?.state === "sending",
  );
  const afterCrash = await TelegramFileReceiptStore.open(root, { now, isProcessAlive: () => false });
  const uncertain = await afterCrash.get({ chatId: "100", idempotencyKey: "cover:crash:1" });
  check("sending мёртвого PID становится indeterminate", uncertain?.state === "indeterminate");
  const blocked = await afterCrash.reserve(identity("100", "cover:crash:1", crashPayload, crashEffect));
  check("indeterminate нельзя автоматически отправить повторно", !blocked.acquired && blocked.receipt.state === "indeterminate");
  const crashCopyPayload = payload("D:/copy/crash-renamed.png", "Crash", "b");
  const blockedNewKey = await afterCrash.reserve(identity(
    "100",
    "cover:crash:copy",
    crashCopyPayload,
    crashEffect,
  ));
  check(
    "indeterminate блокирует новый key и иной canonical path",
    !blockedNewKey.acquired
      && blockedNewKey.matchedBy === "effectFingerprint"
      && blockedNewKey.receipt.state === "indeterminate",
  );
  const afterSecondRestart = await TelegramFileReceiptStore.open(root, { now });
  check(
    "indeterminate effect alias остаётся терминальным после restart",
    (await afterSecondRestart.get({ chatId: "100", idempotencyKey: "cover:crash:copy" }))?.state
      === "indeterminate",
  );

  console.log("Recovery без повторного open после смерти owner:");
  const overlapDir = join(root, "overlap-recovery");
  const ownerStore = await TelegramFileReceiptStore.open(overlapDir);
  const overlapReservedPayload = payload("C:/overlap/reserved.png", "Overlap reserved", "3");
  const overlapReservedEffect = effect("Overlap reserved", "3");
  const overlapReserved = await ownerStore.reserve(identity(
    "overlap",
    "reserved-owner",
    overlapReservedPayload,
    overlapReservedEffect,
  ));
  let ownerAlive = true;
  const observerStore = await TelegramFileReceiptStore.open(overlapDir, {
    isProcessAlive: () => ownerAlive,
  });
  ownerAlive = false;
  const recoveredWithoutOpen = await observerStore.reserve(identity(
    "overlap",
    "reserved-owner",
    overlapReservedPayload,
    overlapReservedEffect,
  ));
  check(
    "уже открытый B переоценивает dead RESERVED и безопасно получает attempt 2",
    recoveredWithoutOpen.acquired
      && recoveredWithoutOpen.receipt.attempt === 2
      && recoveredWithoutOpen.receipt.reservationId !== overlapReserved.receipt.reservationId,
  );

  const overlapSendingPayload = payload("C:/overlap/sending.png", "Overlap sending", "4");
  const overlapSendingEffect = effect("Overlap sending", "4");
  const overlapSending = await ownerStore.reserve(identity(
    "overlap",
    "sending-owner",
    overlapSendingPayload,
    overlapSendingEffect,
  ));
  await ownerStore.markSending(reference(overlapSending.receipt));
  ownerAlive = true;
  const sendingObserver = await TelegramFileReceiptStore.open(overlapDir, {
    isProcessAlive: () => ownerAlive,
  });
  ownerAlive = false;
  const sendingBlockedWithoutOpen = await sendingObserver.reserve(identity(
    "overlap",
    "sending-new-key",
    payload("D:/overlap/renamed-sending.jpg", "Overlap sending", "4"),
    overlapSendingEffect,
  ));
  check(
    "уже открытый B переводит dead SENDING в indeterminate и блокирует новый key",
    !sendingBlockedWithoutOpen.acquired
      && sendingBlockedWithoutOpen.matchedBy === "effectFingerprint"
      && sendingBlockedWithoutOpen.receipt.state === "indeterminate"
      && sendingBlockedWithoutOpen.sourceReceipt?.idempotencyKey === "sending-owner",
  );

  console.log("Crash до начала сети безопасно повторяется:");
  const reservedPayload = payload("C:/outbox/reserved.png", "Reserved", "c");
  const reservedEffect = effect("Reserved", "c");
  const beforeNetwork = await afterSecondRestart.reserve(identity(
    "100",
    "cover:reserved:1",
    reservedPayload,
    reservedEffect,
  ));
  const liveReservationOpen = await TelegramFileReceiptStore.open(root, { now });
  check(
    "живой reserved PID не перехватывается при open",
    (await liveReservationOpen.get({ chatId: "100", idempotencyKey: "cover:reserved:1" }))?.state === "reserved",
  );
  const reservedRestart = await TelegramFileReceiptStore.open(root, { now, isProcessAlive: () => false });
  const recoveredReservation = await reservedRestart.get({ chatId: "100", idempotencyKey: "cover:reserved:1" });
  check("reserved мёртвого PID становится failed_before_send", recoveredReservation?.state === "failed_before_send");
  const retried = await reservedRestart.reserve(identity(
    "100",
    "cover:reserved:1",
    reservedPayload,
    reservedEffect,
  ));
  check(
    "failed_before_send выдаёт ровно новую reservation",
    retried.acquired && retried.receipt.reservationId !== beforeNetwork.receipt.reservationId && retried.receipt.attempt === 2,
  );
  await rejects(
    "старый reservation token не может менять новый attempt",
    () => reservedRestart.markSending(reference(beforeNetwork.receipt)),
    TelegramReceiptStateError,
    /stale|foreign/,
  );
  await reservedRestart.markFailedBeforeSend(reference(retried.receipt), { reason: "local file vanished" });
  const safeRetry = await reservedRestart.reserve(identity(
    "100",
    "cover:reserved:1",
    reservedPayload,
    reservedEffect,
  ));
  check("явный pre-send failure допускает один новый attempt", safeRetry.acquired && safeRetry.receipt.attempt === 3);

  // The previous instance deliberately reports every PID dead to simulate a
  // restart. Normal work below must use the real liveness probe.
  const normalStore = await TelegramFileReceiptStore.open(root, { now });

  const rejectedPayload = payload("C:/outbox/rejected.png", "Rejected", "d");
  const rejectedEffect = effect("Rejected", "d");
  const rejected = await normalStore.reserve(identity(
    "100",
    "cover:telegram-rejected:1",
    rejectedPayload,
    rejectedEffect,
  ));
  await normalStore.markSending(reference(rejected.receipt));
  await normalStore.markFailedBeforeSend(reference(rejected.receipt), { reason: "Telegram HTTP 400" });
  const retryRejected = await normalStore.reserve(identity(
    "100",
    "cover:telegram-rejected:1",
    rejectedPayload,
    rejectedEffect,
  ));
  check("явно отклонённый Telegram request допускает безопасный retry", retryRejected.acquired);

  console.log("Коллизии ключей и изоляция chatId:");
  await rejects(
    "тот же chat+key с другим payload отклоняется",
    () => normalStore.reserve(identity(
      "100",
      "cover:a:1",
      payload("C:/outbox/article-b.png", "Обложка B", "e"),
      effect("Обложка B", "e"),
    )),
    TelegramReceiptCollisionError,
    /different Telegram payload/,
  );
  const otherChat = await normalStore.reserve(identity("200", "cover:a:1", payloadACopy, effectA));
  check("тот же effect в другом чате независим", otherChat.acquired);

  console.log("Конкурентная сериализация внутри процесса:");
  const parallelPayload = payload("C:/outbox/parallel.png", "Parallel", "f");
  const parallelEffect = effect("Parallel", "f");
  const same = await Promise.all(
    Array.from({ length: 20 }, () => normalStore.reserve(identity(
      "100",
      "cover:parallel:same",
      parallelPayload,
      parallelEffect,
    ))),
  );
  check("из 20 одновременных reserve право получил ровно один", same.filter((item) => item.acquired).length === 1);

  const collisionResults = await Promise.allSettled([
    normalStore.reserve(identity(
      "100",
      "cover:parallel:collision",
      payload("C:/outbox/collision-a.png", "Collision A", "1"),
      effect("Collision A", "1"),
    )),
    normalStore.reserve(identity(
      "100",
      "cover:parallel:collision",
      payload("C:/outbox/collision-b.png", "Collision B", "2"),
      effect("Collision B", "2"),
    )),
  ]);
  check(
    "конкурирующие разные payload не перезаписывают друг друга",
    collisionResults.filter((item) => item.status === "fulfilled").length === 1
      && collisionResults.some((item) => item.status === "rejected" && item.reason instanceof TelegramReceiptCollisionError),
  );

  const parallelStore = await TelegramFileReceiptStore.open(root, { now });
  const many = await Promise.all(
    Array.from({ length: 30 }, (_, index) => (index % 2 ? normalStore : parallelStore).reserve(identity(
      "bulk",
      `cover:${index}`,
      fingerprintTelegramPayload({ index, path: `C:/bulk/${index}.png` }),
      fingerprintTelegramPayload({ index, sha: String(index).padStart(64, "0") }),
    ))),
  );
  check("30 конкурентных записей через два instance не потеряны", many.every((item) => item.acquired));
  const onDisk = JSON.parse(readFileSync(file, "utf8"));
  check("после конкурентных операций на диске целый JSON", onDisk.version === 1 && Object.keys(onDisk.receipts).length >= 39);

  console.log("Межпроцессный mutex:");
  const sameProcessRun = await runReserveWorkers(root, "same-key", 16, (index) => ({
    chatId: "process-race",
    idempotencyKey: "one-key",
    payloadFingerprint: fingerprintTelegramPayload({ file: "same", index: 0 }),
    effectFingerprint: fingerprintTelegramPayload({ effect: "same" }),
  }));
  check(
    "16 Node-процессов завершились без EPERM/ошибок",
    sameProcessRun.results.every((result) => !result.error) && sameProcessRun.exitCodes.every((code) => code === 0),
    JSON.stringify(sameProcessRun.results.filter((result) => result.error)),
  );
  check(
    "на одном stateDir/key ровно один процесс получил acquired",
    sameProcessRun.results.filter((result) => result.acquired).length === 1,
  );
  const sameDisk = JSON.parse(readFileSync(join(sameProcessRun.stateDir, "telegram-file-receipts.json"), "utf8"));
  check("same-key гонка оставила ровно одну целую запись", Object.keys(sameDisk.receipts).length === 1);

  const distinctProcessRun = await runReserveWorkers(root, "distinct-keys", 16, (index) => ({
    chatId: "process-bulk",
    idempotencyKey: `key-${index}`,
    payloadFingerprint: fingerprintTelegramPayload({ file: index, path: `C:/process/${index}` }),
    effectFingerprint: fingerprintTelegramPayload({ effect: index }),
  }));
  check(
    "16 независимых процессов не потеряли ни одной RMW записи",
    distinctProcessRun.results.every((result) => result.acquired)
      && distinctProcessRun.exitCodes.every((code) => code === 0),
  );
  const distinctDisk = JSON.parse(readFileSync(join(distinctProcessRun.stateDir, "telegram-file-receipts.json"), "utf8"));
  check("на диске присутствуют все 16 process-level записей", Object.keys(distinctDisk.receipts).length === 16);

  console.log("Stale/live lock fail-closed:");
  const liveLockDir = join(root, "live-lock");
  mkdirSync(liveLockDir, { recursive: true });
  const liveLockFile = join(liveLockDir, "telegram-file-receipts.json.lock");
  writeLock(liveLockFile, 424242, "live-token");
  const eperm = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
  await rejects(
    "EPERM при probe PID считается живым владельцем и даёт controlled timeout",
    () => TelegramFileReceiptStore.open(liveLockDir, {
      lockTimeoutMs: 30,
      lockPollMs: 2,
      isProcessAlive: () => { throw eperm; },
    }),
    TelegramReceiptLockTimeoutError,
    /timed out/,
  );
  check("lock предположительно живого PID не удалён", existsSync(liveLockFile));
  rmSync(liveLockFile, { force: true });

  const staleLockDir = join(root, "stale-lock");
  mkdirSync(staleLockDir, { recursive: true });
  const staleLockFile = join(staleLockDir, "telegram-file-receipts.json.lock");
  writeLock(staleLockFile, 424243, "dead-token");
  const reapedStore = await TelegramFileReceiptStore.open(staleLockDir, {
    lockTimeoutMs: 1_000,
    lockPollMs: 2,
    isProcessAlive: () => false,
  });
  const afterReap = await reapedStore.reserve(identity(
    "stale",
    "after-reap",
    fingerprintTelegramPayload({ payload: "after-reap" }),
    fingerprintTelegramPayload({ effect: "after-reap" }),
  ));
  check("lock мёртвого PID удалён и операция продолжилась", afterReap.acquired && !existsSync(staleLockFile));

  // Три случая, в которых замок оставался навсегда: номер умершего владельца у другого процесса,
  // файл замка без владельца и остаток прежней версии, упавшей посреди снятия.
  const aged = (path, ms) => { const at = new Date(Date.now() - ms); utimesSync(path, at, at); };
  const reusedDir = join(root, "reused-pid");
  mkdirSync(reusedDir, { recursive: true });
  const reusedLock = join(reusedDir, "telegram-file-receipts.json.lock");
  writeLock(reusedLock, 424243, "reused-token");
  aged(reusedLock, LOCK_STALE_MS + 1_000);
  mkdirSync(`${reusedLock}.reaper`);
  writeFileSync(`${reusedLock}.candidate.1.x`, "");
  aged(`${reusedLock}.reaper`, 2 * 3600_000);
  aged(`${reusedLock}.candidate.1.x`, 2 * 3600_000);
  writeFileSync(`${reusedLock}.candidate.2.x`, "");
  writeFileSync(join(reusedDir, "other.json"), "{}");
  aged(join(reusedDir, "other.json"), 2 * 3600_000);
  await TelegramFileReceiptStore.open(reusedDir, { lockTimeoutMs: 1_000, lockPollMs: 2, isProcessAlive: () => true });
  check("старый замок снят, хотя его номер теперь у живого процесса", !existsSync(reusedLock));
  check("обломки прежнего замка убраны, свежие и чужие файлы целы",
    JSON.stringify(readdirSync(reusedDir).sort()) === JSON.stringify(["other.json", "telegram-file-receipts.json.lock.candidate.2.x"]), readdirSync(reusedDir).join(", "));
  check("срок брошенного замка меньше срока ожидания", LOCK_STALE_MS < DEFAULT_LOCK_TIMEOUT_MS);

  // Замок сняли, пока процесс стоял: файл уже правит другой — поверх не пишется.
  const lostDir = join(root, "lost-lock");
  const lostFile = join(lostDir, "telegram-file-receipts.json");
  let steal = false;
  const loser = await TelegramFileReceiptStore.open(lostDir, {
    now: () => { if (steal) writeLock(`${lostFile}.lock`, process.pid, "other-owner"); return new Date(Date.UTC(2026, 8, 3)); },
  });
  const entry = (key) => identity("lost", key, fingerprintTelegramPayload({ payload: key }), fingerprintTelegramPayload({ effect: key }));
  await loser.reserve(entry("before"));
  const kept = readFileSync(lostFile, "utf8");
  steal = true;
  await rejects("потерянный замок — отказ вместо записи поверх чужой", () => loser.reserve(entry("after")), TelegramReceiptStateError, /lock was lost/);
  check("файл не тронут, временного не осталось", readFileSync(lostFile, "utf8") === kept && !readdirSync(lostDir).some((name) => name.endsWith(".tmp")));
  check("чужой замок не снят", JSON.parse(readFileSync(`${lostFile}.lock`, "utf8")).token === "other-owner");

  const corruptLockDir = join(root, "corrupt-lock");
  mkdirSync(corruptLockDir, { recursive: true });
  const corruptLockFile = join(corruptLockDir, "telegram-file-receipts.json.lock");
  writeFileSync(corruptLockFile, "{broken lock", "utf8");
  await rejects(
    "битый свежий mutex: его могут писать прямо сейчас — ждём",
    () => TelegramFileReceiptStore.open(corruptLockDir, { lockTimeoutMs: 30, lockPollMs: 2 }),
    TelegramReceiptLockTimeoutError,
    /timed out/,
  );
  check("битый свежий mutex не тронут", existsSync(corruptLockFile));
  aged(corruptLockFile, LOCK_STALE_MS + 1_000);
  await TelegramFileReceiptStore.open(corruptLockDir, { lockTimeoutMs: 1_000, lockPollMs: 2 });
  check("битый старый mutex снят", !existsSync(corruptLockFile));

  console.log("Срок хранения:");
  const keepDir = mkdtempSync(join(tmpdir(), "codex-telegram-receipts-keep-"));
  try {
    const DAY = 24 * 3600_000;
    let clock = Date.UTC(2026, 8, 3);
    const keep = (options = {}) => TelegramFileReceiptStore.open(keepDir, { now: () => new Date(clock), ...options });
    const keys = async (from) => (await from.list()).map((item) => item.idempotencyKey).sort();
    const aged = await keep();
    const put = (key, letter) => aged.reserve(identity("1", key, payload(`C:/${key}.png`, key, letter), effect(key, letter)));
    for (const [key, letter] of [["sent", "1"], ["failed", "2"], ["unknown", "3"], ["sending", "4"]]) {
      const ref = reference((await put(key, letter)).receipt);
      if (key === "failed") { await aged.markFailedBeforeSend(ref); continue; }
      await aged.markSending(ref);
      if (key === "sent") await aged.markSent(ref, { telegramMessageId: 1 });
      if (key === "unknown") await aged.markIndeterminate(ref);
    }
    await put("reserved", "5");
    clock += 6 * DAY;
    await put("fresh", "6");
    check("шесть дней — все на месте", (await keys(aged)).length === 6);
    clock += 1.5 * DAY;
    await put("next", "7");
    check("через неделю новая отправка убирает завершённые, начатые и свежие остаются", (await keys(aged)).join() === "fresh,next,reserved,sending", (await keys(aged)).join());
    await aged.markFailedBeforeSend(reference((await aged.get({ chatId: "1", idempotencyKey: "fresh" }))));
    clock += 8 * DAY;
    check("и при запуске моста", (await keys(await keep())).join() === "next,reserved,sending");
    const again = await aged.reserve(identity("1", "sent", payload("C:/sent.png", "sent", "1"), effect("sent", "1")));
    check("после срока тот же файл можно отправить снова", again.acquired);
  } finally {
    removeTestDir(keepDir);
  }

  console.log("Повреждение store fail-closed:");
  const corruptDir = mkdtempSync(join(tmpdir(), "codex-telegram-receipts-corrupt-"));
  try {
    writeFileSync(join(corruptDir, "telegram-file-receipts.json"), "{broken json", "utf8");
    await rejects(
      "битый receipt store не сбрасывается молча",
      () => TelegramFileReceiptStore.open(corruptDir),
      Error,
      /invalid JSON/,
    );
  } finally {
    removeTestDir(corruptDir);
  }
} finally {
  removeTestDir(root);
}

console.log("");
if (failed) {
  console.log(`ПРОВАЛЕНО проверок: ${failed} из ${failed + passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);

function writeLock(file, pid, token) {
  writeFileSync(file, `${JSON.stringify({
    version: 1,
    pid,
    token,
    createdAt: new Date().toISOString(),
  })}\n`, "utf8");
}

async function runReserveWorkers(parentDir, name, count, identityForIndex) {
  const runDir = join(parentDir, `workers-${name}`);
  const stateDir = join(runDir, "state");
  const startFile = join(runDir, "start");
  const releaseFile = join(runDir, "release");
  mkdirSync(stateDir, { recursive: true });
  const workerFile = fileURLToPath(new URL("./fixtures/telegram-receipt-reserve-worker.mjs", import.meta.url));
  const children = [];
  const readyFiles = [];
  const resultFiles = [];

  for (let index = 0; index < count; index++) {
    const readyFile = join(runDir, `ready-${index}`);
    const resultFile = join(runDir, `result-${index}.json`);
    const configFile = join(runDir, `config-${index}.json`);
    readyFiles.push(readyFile);
    resultFiles.push(resultFile);
    writeFileSync(configFile, JSON.stringify({
      stateDir,
      readyFile,
      resultFile,
      startFile,
      releaseFile,
      identity: identityForIndex(index),
      deadlineMs: WORKER_DEADLINE_MS,
    }), "utf8");
    const child = spawn(process.execPath, [workerFile, configFile], {
      cwd: dirname(workerFile),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stderrText = "";
    child.stderr.on("data", (chunk) => { child.stderrText += chunk.toString(); });
    children.push(child);
  }

  // Under `node --test tests/*.mjs` every file runs in parallel, and starting
  // sixteen Node processes on a loaded machine can take longer than
  // 20 s (the worker fixture waits as long). The deadline is
  // generous; a worker that DIES before reporting fails the wait at once with
  // its own stderr instead of looking like a slow start.
  await waitForFiles(readyFiles, WORKER_DEADLINE_MS, children);
  writeFileSync(startFile, "go\n", "utf8");
  await waitForFiles(resultFiles, WORKER_DEADLINE_MS, children);
  const results = resultFiles.map((resultFile) => JSON.parse(readFileSync(resultFile, "utf8")));
  writeFileSync(releaseFile, "release\n", "utf8");
  const exitCodes = await Promise.all(children.map(waitForChild));
  return { stateDir, results, exitCodes };
}

async function waitForFiles(files, timeoutMs, children = []) {
  const startedAt = Date.now();
  for (;;) {
    if (files.every((file) => existsSync(file))) return;
    const dead = children.findIndex((child, index) => child.exitCode !== null && !existsSync(files[index]));
    if (dead >= 0) {
      throw new Error(`worker ${dead} exited (${children[dead].exitCode}) before ${files[dead]}: ${children[dead].stderrText.trim()}`);
    }
    if (Date.now() - startedAt >= timeoutMs) {
      throw new Error(`timed out waiting for ${files.filter((file) => !existsSync(file)).join(", ")}`);
    }
    await delay(10);
  }
}

function waitForChild(child) {
  return new Promise((resolve, reject) => {
    const done = (code) => {
      if (code !== 0 && child.stderrText) console.error(child.stderrText.trim());
      resolve(code);
    };
    if (child.exitCode !== null) { done(child.exitCode); return; }
    child.once("error", reject);
    child.once("exit", done);
  });
}
