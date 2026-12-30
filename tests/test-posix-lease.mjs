// Единственность процесса на Linux/macOS (console-core/platform/posix-lease.mjs) —
// исполнением, настоящими процессами и сокетами. На Windows сокетов-файлов у Node
// нет, там своя проверка: test-bridge-instance-lease.mjs. Запускает CI на Ubuntu.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { acquirePosixLease, probeSocket } from "../console-core/platform/posix-lease.mjs";

const skip = process.platform === "win32" && "Unix-сокеты есть только на Linux/macOS";
const DIGEST = "0123456789abcdef";
const MODULE = new URL("../console-core/platform/posix-lease.mjs", import.meta.url).href;

function tempRun() {
  const dir = mkdtempSync(join(tmpdir(), "lease-"));
  return { dir, clean: () => removeTestDir(dir) };
}

// Процесс ждёт строки в stdin (общий старт), пробует взять владение и остаётся жить.
function contender(dir) {
  const code = `
    import { acquirePosixLease } from ${JSON.stringify(MODULE)};
    process.stdout.write("ready\\n");
    process.stdin.once("data", async () => {
      const lease = await acquirePosixLease(${JSON.stringify(DIGEST)}, { runDir: ${JSON.stringify(dir)} });
      process.stdout.write(lease ? "held\\n" : "busy\\n");
    });
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  const line = async (pattern) => { while (!pattern.test(out)) await once(child.stdout, "data"); return pattern.exec(out)[0]; };
  return {
    ready: () => line(/ready/),
    go: () => { child.stdin.write("go\n"); return line(/held|busy/); },
    kill: async () => { if (child.exitCode === null && child.signalCode === null) { const gone = once(child, "exit"); child.kill("SIGKILL"); await gone; } },
  };
}

test("второй не получает владение, после освобождения — получает, файлов не остаётся", { skip }, async () => {
  const { dir, clean } = tempRun();
  try {
    const first = await acquirePosixLease(DIGEST, { runDir: dir });
    assert.ok(first);
    assert.equal(await acquirePosixLease(DIGEST, { runDir: dir }), null);
    assert.equal(await probeSocket(first.path), true, "неудачная попытка не тронула сокет владельца");
    const other = await acquirePosixLease("fedcba9876543210", { runDir: dir });
    assert.ok(other, "другой агент — другое владение");
    await other.release();
    await first.release();
    const next = await acquirePosixLease(DIGEST, { runDir: dir });
    assert.ok(next);
    await next.release();
    assert.deepEqual(readdirSync(dir), []);
  } finally { clean(); }
});

test("владелец убит SIGKILL — файл остался, но владение свободно", { skip, timeout: 30_000 }, async () => {
  const { dir, clean } = tempRun();
  const owner = contender(dir);
  try {
    await owner.ready();
    assert.equal(await owner.go(), "held");
    assert.equal(await acquirePosixLease(DIGEST, { runDir: dir }), null, "пока жив — занято");
    await owner.kill();
    assert.equal(readdirSync(dir).length, 1, "брошенный сокет на месте");
    const next = await acquirePosixLease(DIGEST, { runDir: dir });
    assert.ok(next, "после падения агент поднимается");
    assert.equal(readdirSync(dir).length, 1, "брошенный сокет убран");
    await next.release();
  } finally { await owner.kill(); clean(); }
});

test("гонка процессов за брошенный сокет: владельцев никогда не больше одного", { skip, timeout: 120_000 }, async () => {
  const { dir, clean } = tempRun();
  let winners = 0;
  try {
    for (let round = 0; round < 8; round++) {
      // Прошлый победитель убит и оставил файл — в каждом круге, кроме первого.
      const all = Array.from({ length: 8 }, () => contender(dir));
      try {
        await Promise.all(all.map((c) => c.ready()));
        const held = (await Promise.all(all.map((c) => c.go()))).filter((r) => r === "held").length;
        assert.ok(held <= 1, `круг ${round}: владельцев ${held}`);
        winners += held;
      } finally { await Promise.all(all.map((c) => c.kill())); }
    }
    assert.ok(winners > 0, "хоть раз кто-то должен победить, иначе проверка пустая");
  } finally { clean(); }
});

test("непонятный ответ другого сокета — отказ, и его файл не удаляется", { skip }, async () => {
  const { dir, clean } = tempRun();
  try {
    const first = await acquirePosixLease(DIGEST, { runDir: dir });
    const before = readdirSync(dir);
    assert.equal(await acquirePosixLease(DIGEST, { runDir: dir, probe: async () => true }), null);
    assert.deepEqual(readdirSync(dir), before);
    await first.release();
  } finally { clean(); }
});

test("слишком длинный путь — понятная ошибка до создания сокета", async () => {
  await assert.rejects(acquirePosixLease(DIGEST, { runDir: join(tmpdir(), "x".repeat(120)) }), /слишком длинный путь сокета/);
});
