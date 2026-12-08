import { access, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TelegramFileReceiptStore } from "../../codex-bridge/telegram-receipt-store.mjs";

const configFile = process.argv[2];
if (!configFile) throw new Error("worker config path is required");
const config = JSON.parse(await readFile(configFile, "utf8"));
const deadlineMs = Number(config.deadlineMs) || 20_000;

let result = null;
let exitCode = 0;
try {
  const store = await TelegramFileReceiptStore.open(config.stateDir, {
    lockTimeoutMs: deadlineMs,
    lockPollMs: 2,
  });
  await writeFile(config.readyFile, "ready\n", "utf8");
  await waitForFile(config.startFile, deadlineMs);
  result = await store.reserve(config.identity);
} catch (error) {
  exitCode = 1;
  result = {
    error: {
      name: error?.name ?? "Error",
      code: error?.code ?? null,
      message: error?.message ?? String(error),
    },
  };
}

await writeJsonAtomically(config.resultFile, result);
await waitForFile(config.releaseFile, deadlineMs).catch(() => {});
process.exitCode = exitCode;

async function waitForFile(file, timeoutMs) {
  const startedAt = Date.now();
  for (;;) {
    try {
      await access(file);
      return;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (Date.now() - startedAt >= timeoutMs) throw new Error(`timed out waiting for ${file}`);
    await delay(5);
  }
}

async function writeJsonAtomically(file, value) {
  const temporary = join(dirname(file), `.${process.pid}.${Date.now()}.tmp`);
  await writeFile(temporary, `${JSON.stringify(value)}\n`, "utf8");
  await rename(temporary, file);
}
