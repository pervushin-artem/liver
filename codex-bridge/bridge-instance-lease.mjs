import { createHash } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";

import { foldPathCase } from "../console-core/platform/paths.mjs";
import { acquirePosixLease, defaultRunDir } from "../console-core/platform/posix-lease.mjs";
import { securePrivateDir } from "../console-core/private-dirs.mjs";

export class BridgeAlreadyRunningError extends Error {
  constructor(stateDir, cause = null) {
    super(`Telegram bridge уже запущен для stateDir: ${resolve(stateDir)}`, cause ? { cause } : undefined);
    this.name = "BridgeAlreadyRunningError";
    this.code = "BRIDGE_ALREADY_RUNNING";
  }
}

export async function bridgeLeasePipeName(stateDir) {
  const resolvedStateDir = resolve(stateDir);
  await mkdir(resolvedStateDir, { recursive: true });
  const canonicalStateDir = (await realpath(resolvedStateDir))
    .replaceAll("/", "\\")
    .toLowerCase();
  const digest = createHash("sha256").update(canonicalStateDir).digest("hex");
  return `\\\\.\\pipe\\agent-console-codex-bridge-${digest}`;
}

// Linux и macOS: Unix-сокет (console-core/platform/posix-lease.mjs).
async function acquireOnPosix(stateDir) {
  await mkdir(resolve(stateDir), { recursive: true });
  const real = await realpath(resolve(stateDir));
  // Диск macOS обычно не различает регистр: одна папка — одно владение.
  const canonical = foldPathCase(real);
  const digest = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  const runDir = defaultRunDir();
  securePrivateDir(runDir);
  const lease = await acquirePosixLease(digest, { runDir });
  if (!lease) throw new BridgeAlreadyRunningError(stateDir);
  return Object.freeze({ pipeName: lease.path, release: lease.release });
}

export async function acquireBridgeInstanceLease(stateDir) {
  if (process.platform !== "win32") return acquireOnPosix(stateDir);
  const pipeName = await bridgeLeasePipeName(stateDir);
  const server = createServer((socket) => socket.destroy());

  await new Promise((resolveListen, rejectListen) => {
    const onError = (error) => {
      server.removeListener("listening", onListening);
      if (error?.code === "EADDRINUSE") {
        rejectListen(new BridgeAlreadyRunningError(stateDir, error));
        return;
      }
      rejectListen(error);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(pipeName);
  });

  let released = false;
  return Object.freeze({
    pipeName,
    async release() {
      if (released) return;
      released = true;
      await new Promise((resolveClose, rejectClose) => {
        server.close((error) => {
          if (error && error.code !== "ERR_SERVER_NOT_RUNNING") rejectClose(error);
          else resolveClose();
        });
      });
    },
  });
}
