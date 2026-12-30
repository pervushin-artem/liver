// Один запущенный экземпляр на каталог агента и на бота (Linux и macOS). Замок — сокет
// процесса (console-core/platform/posix-lease.mjs): процесс умер, хоть от SIGKILL, — замок свободен.
// На Windows те же два замка — мьютексы лаунчера (panel/agent-instance.ps1). Два потребителя
// одного бота не получают сообщений, даже если каталоги у них разные.

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";

import { acquirePosixLease, defaultRunDir } from "./platform/posix-lease.mjs";
import { pathKey } from "./platform/paths.mjs";
import { securePrivateDir } from "./private-dirs.mjs";

export class AgentAlreadyRunningError extends Error {
  constructor(reason) {
    super(reason === "bot" ? "уже запущен другой агент с этим же ботом" : "этот агент уже запущен");
    this.name = "AgentAlreadyRunningError";
    this.reason = reason;
  }
}

const digest = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** Имя замка каталога агента (настоящий путь: ссылки не дают второго имени). Каталога нет — ENOENT. */
export function agentDirLeaseDigest(stateDir) {
  return digest(`agent-dir:${pathKey(realpathSync.native(stateDir))}`);
}

/**
 * Занять каталог и бота. Бот — по его номеру (до двоеточия): после замены токена это тот же
 * бот. Порядок всегда один. Заняты — AgentAlreadyRunningError, и ничего не остаётся занятым.
 */
export async function acquireAgentLease(stateDir, token, { runDir = defaultRunDir() } = {}) {
  const botId = /^(\d+):/.exec(token)?.[1];
  if (!botId) throw new Error("токен бота не похож на токен BotFather");
  securePrivateDir(runDir);
  const held = [];
  const release = async () => { for (const lease of held.splice(0).reverse()) await lease.release(); };
  try {
    for (const [reason, name] of [["dir", agentDirLeaseDigest(stateDir)], ["bot", digest(`agent-bot:${botId}`)]]) {
      const lease = await acquirePosixLease(name, { runDir });
      if (!lease) throw new AgentAlreadyRunningError(reason);
      held.push(lease);
    }
  } catch (error) {
    await release();
    throw error;
  }
  return { release };
}
