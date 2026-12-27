// План запуска агента для лаунчеров (docs/ПЕРЕНОС.md): пока — изоляция.
// Лаунчер на PowerShell получает готовый ответ и сам ничего не считает.
//
// node console-core/launch-plan.mjs isolation --agent <id>
//
// Ответ — одна строка JSON, только ASCII (PowerShell 5.1 читает stdout в кодировке
// консоли). Любой сбой — код 1 и {"ok":false,"error":…}: без плана лаунчер агента не
// поднимает, иначе он работал бы без запретов.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { loadConfig } from "./config.mjs";
import { knownEngine } from "./engines.mjs";
import { claudeDenyRules, codexIsolationPlan } from "./isolation.mjs";

import { isMain } from "./platform/is-main.mjs";
export function isolationLaunchPlan(agentId, { env = process.env, config = loadConfig() } = {}) {
  const agent = config?.agents.find((a) => a.id === agentId);
  if (!agent) throw new Error(`в реестре нет агента ${agentId}`);
  // План изоляции — того ведущего, под которым работает движок (harness таблицы движков).
  const harness = knownEngine(agent.engine)?.harness;
  if (harness === "claude") return { ok: true, engine: agent.engine, ...claudeDenyRules(config, agentId, { env }) };
  if (harness === "codex") {
    const plan = codexIsolationPlan(config, agentId, { env });
    // Готовые строки для моста: ConvertTo-Json в PowerShell 5.1 искажает вложенные и
    // одноэлементные массивы.
    return {
      ok: true, engine: agent.engine, ...plan,
      permissionsJson: plan.profile ? JSON.stringify(plan.profile) : "",
      writableRootsJson: plan.writableRoots.length ? JSON.stringify(plan.writableRoots) : "",
      // Адресат в группе и сторож петли (chatRouting реестра, уже в полной форме) — строкой для
      // CODEX_TELEGRAM_CHAT_ROUTING: оба лаунчера кладут мосту одно и то же.
      chatRoutingJson: JSON.stringify(agent.chatRouting ?? {}),
    };
  }
  throw new Error(`неизвестный движок агента ${agentId}: ${agent.engine}`);
}

const ascii = (value) => JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

function main([command, flag, agentId, ...rest]) {
  try {
    if (command !== "isolation" || flag !== "--agent" || !agentId || rest.length) throw new Error("использование: launch-plan.mjs isolation --agent <id>");
    process.stdout.write(`${ascii(isolationLaunchPlan(agentId))}\n`);
  } catch (error) {
    process.stdout.write(`${ascii({ ok: false, error: String(error?.message ?? error) })}\n`);
    process.exitCode = 1;
  }
}

const realPath = (path) => { try { return realpathSync.native(path); } catch { return null; } };
if (isMain(import.meta.url)) main(process.argv.slice(2));
