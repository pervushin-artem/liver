#!/usr/bin/env node
// За компьютером ли этот агент — для его собственных скриптов, которые сами шлют ввод в
// программу (долгая работа под computer_reserve, docs/ЧАТЫ.md «Один компьютер на всех агентов»).
//
//   node ".../console-core/computer-status.mjs" --home "<каталог консоли>" --agent <id> [--json]
//
// Код выхода 0 — компьютер у этого агента, ввод можно слать; 3 — не у него (свободен, у
// другого агента, у владельца после Ctrl+Esc, резерв истёк, держатель умер): скрипт должен
// встать на паузу. 2 — неверные аргументы. 4 — файл аренды не прочесть (нет прав: песочница
// Codex каталог консоли не читает) — тоже пауза, но причина другая. Только чтение файла аренды: изменить её отсюда нельзя.
// Дёшево: одно чтение файла, без замка и без тяжёлых модулей — опрашивать можно раз в секунду.
// Каталог консоли — --home (агенту его подставляет ответ computer_reserve и памятка), без него —
// AGENT_CONSOLE_HOME или обычное место (console-core/paths.mjs).

import { readFileSync } from "node:fs";

import { leaseFile, leaseStale, readLeaseFile, stopMarked } from "./computer-lease-file.mjs";
import { isMain } from "./platform/is-main.mjs";

export const HELD = 0;
export const NOT_HELD = 3;
export const UNREADABLE = 4;

/** Что сказать скрипту: { code, state, holder?, reservedUntil? } — без чтения чужих данных сверх нужного. */
export function computerStatus(agentId, { env = process.env, now = Date.now(), alive } = {}) {
  try { readFileSync(leaseFile(env)); } catch (error) { if (error.code !== "ENOENT") return { code: UNREADABLE, state: "unreadable" }; }
  const { holder } = readLeaseFile(env);
  // Владелец забрал управление: метка пишется сразу, раньше аренды — скрипт встаёт на паузу.
  if (stopMarked(env, agentId)) return { code: NOT_HELD, state: "owner" };
  const stale = leaseStale(env, holder, { now, ...(alive ? { alive } : {}) });
  if (!holder || stale) return { code: NOT_HELD, state: "free" };
  if (holder.owner) return { code: NOT_HELD, state: "owner", since: holder.since };
  // Кто держит — не говорим: скрипту хватит «не ты», а держатель может быть из закрытого проекта.
  if (holder.agentId !== agentId) return { code: NOT_HELD, state: "other" };
  return { code: HELD, state: "mine", since: holder.since, ...(holder.reservedUntil ? { reservedUntil: holder.reservedUntil } : {}) };
}

export function parseArgs(argv) {
  const out = { json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") out.json = true;
    else if (a === "--agent" || a === "--home") out[a.slice(2)] = argv[++i];
    else if (a !== "status") throw new Error(`unknown argument ${a}`);
  }
  if (!String(out.agent ?? "").trim()) throw new Error("--agent <id> is required");
  return out;
}

if (isMain(import.meta.url)) {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (error) { process.stderr.write(`${error.message}\n`); process.exit(2); }
  const env = args.home ? { ...process.env, AGENT_CONSOLE_HOME: args.home } : process.env;
  const result = computerStatus(String(args.agent).trim(), { env });
  process.stdout.write(args.json ? `${JSON.stringify(result)}\n` : `${result.state}\n`);
  process.exit(result.code);
}
