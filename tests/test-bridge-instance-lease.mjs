import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, symlink } from "node:fs/promises";
import { killAndWait, removeTestDir } from "./helpers/cleanup.mjs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireBridgeInstanceLease,
  bridgeLeasePipeName,
} from "../codex-bridge/bridge-instance-lease.mjs";

let failed = 0;
let passed = 0;
let skipped = 0;
function check(name, condition) {
  if (condition) {
    passed++;
    console.log(`  OK   ${name}`);
  } else {
    failed++;
    console.log(`  ПРОВАЛ ${name}`);
  }
}

function skip(name, details) {
  skipped++;
  console.log(`  SKIP ${name}: ${details}`);
}

const root = await mkdtemp(join(tmpdir(), "codex-bridge-lease-"));
let first = null;
let replacement = null;
let ownerChild = null;
let junctionLease = null;
try {
  console.log("Node-owned singleton lease:");
  const stateDir = join(root, "State");
  first = await acquireBridgeInstanceLease(stateDir);
  const physicalStateDir = (await realpath(stateDir)).replaceAll("/", "\\").toLowerCase();
  const expectedPipe = `\\\\.\\pipe\\agent-console-codex-bridge-${
    createHash("sha256").update(physicalStateDir).digest("hex")
  }`;
  check("pipe name is derived from the existing directory realpath",
    await bridgeLeasePipeName(stateDir) === expectedPipe);
  if (process.platform === "win32") {
    check("pipe name deterministic for equivalent Windows path casing",
      await bridgeLeasePipeName(stateDir) === await bridgeLeasePipeName(stateDir.toUpperCase()));
  } else {
    skip("Windows path casing", "test is only meaningful on Windows");
  }

  let conflict = null;
  try {
    await acquireBridgeInstanceLease(stateDir);
  } catch (error) {
    conflict = error;
  }
  check("second listener is rejected", conflict?.code === "BRIDGE_ALREADY_RUNNING");

  await first.release();
  first = null;
  replacement = await acquireBridgeInstanceLease(stateDir);
  check("lease becomes available after owning Node closes it", Boolean(replacement?.pipeName));

  console.log("Physical path aliases:");
  const junctionTarget = join(root, "junction-target-state");
  const junctionAlias = join(root, "junction-alias-state");
  await mkdir(junctionTarget, { recursive: true });
  let junctionAvailable = true;
  try {
    await symlink(junctionTarget, junctionAlias, "junction");
  } catch (error) {
    if (["EPERM", "EACCES", "ENOSYS", "UNKNOWN"].includes(error?.code)) {
      junctionAvailable = false;
      skip("Windows junction alias", `${error.code}: ${error.message}`);
    } else {
      throw error;
    }
  }
  if (junctionAvailable) {
    check("junction and target resolve to the same pipe",
      await bridgeLeasePipeName(junctionTarget) === await bridgeLeasePipeName(junctionAlias));
    junctionLease = await acquireBridgeInstanceLease(junctionTarget);
    let junctionConflict = null;
    try {
      await acquireBridgeInstanceLease(junctionAlias);
    } catch (error) {
      junctionConflict = error;
    }
    check("junction alias cannot acquire a second lease for the same directory",
      junctionConflict?.code === "BRIDGE_ALREADY_RUNNING");
    await junctionLease.release();
    junctionLease = null;
  }

  await replacement.release();
  replacement = null;
  const childStateDir = join(root, "orphan-owner-state");
  const moduleUrl = new URL("../codex-bridge/bridge-instance-lease.mjs", import.meta.url).href;
  const childScript = [
    `import { acquireBridgeInstanceLease } from ${JSON.stringify(moduleUrl)};`,
    `await acquireBridgeInstanceLease(${JSON.stringify(childStateDir)});`,
    `process.stdout.write("READY\\n");`,
    `await new Promise(() => {});`,
  ].join("\n");
  ownerChild = spawn(process.execPath, ["--input-type=module", "--eval", childScript], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  await new Promise((resolveReady, rejectReady) => {
    const timeout = setTimeout(() => rejectReady(new Error("lease owner child start timeout")), 30_000);
    ownerChild.once("error", rejectReady);
    ownerChild.stdout.once("data", (chunk) => {
      clearTimeout(timeout);
      if (String(chunk).includes("READY")) resolveReady();
      else rejectReady(new Error(`unexpected child output: ${chunk}`));
    });
  });
  let crossProcessConflict = null;
  try {
    await acquireBridgeInstanceLease(childStateDir);
  } catch (error) {
    crossProcessConflict = error;
  }
  check("orphaned Node owner blocks a replacement process", crossProcessConflict?.code === "BRIDGE_ALREADY_RUNNING");
  await killAndWait(ownerChild, { what: "владелец замка" });
  ownerChild = null;
  replacement = await acquireBridgeInstanceLease(childStateDir);
  check("OS releases the lease when owning Node exits", Boolean(replacement?.pipeName));

  const bridgeSource = await import("node:fs/promises").then(({ readFile }) =>
    readFile(new URL("../codex-bridge/bridge.mjs", import.meta.url), "utf8"));
  const acquireAt = bridgeSource.indexOf("await acquireBridgeInstanceLease(stateDir)");
  const pollingAt = bridgeSource.indexOf('telegram("getUpdates"');
  check("bridge acquires lease before Telegram polling", acquireAt >= 0 && acquireAt < pollingAt);
} finally {
  if (ownerChild) await killAndWait(ownerChild, { what: "владелец замка" });
  await first?.release();
  await replacement?.release();
  await junctionLease?.release();
  removeTestDir(root);
}

console.log("");
if (failed) {
  console.log(`ПРОВАЛЕНО проверок: ${failed} из ${failed + passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}${skipped ? `; пропущено: ${skipped}` : ""}`);
