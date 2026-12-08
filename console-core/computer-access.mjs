// Управление компьютером в общем режиме (одна сессия на всех): кому оно положено.
//
// В режиме «сессия на чат» управление получает только личка владельца, и это решает
// роутер. В общем режиме сессия одна на всех, кто может писать агенту, и отличить
// просьбу владельца от чужой она не умеет. Поэтому инструменты получает только агент,
// которому может писать лишь владелец: в одобренном списке доступа ровно его id, групп
// нет. Список под 2FA: расширить его без кода нельзя, а сужение компьютер не открывает.
//
//   node console-core/computer-access.mjs   → JSON {enabled, ownerId, reason}
// Одобренный список — из TELEGRAM_APPROVED_ACCESS (его ставит лаунчер после сверки),
// владелец — из 2FA. Нет 2FA или сверки — нет и управления.

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { readTotpConfig } from "./guard.mjs";

/** {enabled, reason}: snapshot — одобренный список (JSON-строка), ownerId — владелец из 2FA,
 *  staticMode — плагин в режиме static (TELEGRAM_ACCESS_MODE, ставит лаунчер под 2FA). */
export function computerAccess({ snapshot, ownerId, staticMode = false }) {
  const owner = String(ownerId ?? "").trim();
  if (!/^\d{1,20}$/.test(owner)) return { enabled: false, reason: "не включена 2FA с id владельца" };
  let access;
  try { access = JSON.parse(String(snapshot ?? "")); } catch { return { enabled: false, reason: "нет одобренного списка доступа" }; }
  if (!access || typeof access !== "object") return { enabled: false, reason: "нет одобренного списка доступа" };
  const people = Array.isArray(access.allowFrom) ? access.allowFrom.map(String) : [];
  const groups = access.groups && typeof access.groups === "object" ? Object.keys(access.groups) : [];
  // Под 2FA плагин читает список один раз (static) и «pairing» сам сводит к «allowlist»:
  // незнакомец код привязки не получит, пока владелец не одобрит его кодом.
  const policy = staticMode && access.dmPolicy === "pairing" ? "allowlist" : access.dmPolicy;
  if (policy !== "allowlist") return { enabled: false, reason: "личка открыта не только по списку" };
  if (groups.length) return { enabled: false, reason: "агент в группах: там пишут и другие люди" };
  if (people.length !== 1 || people[0] !== owner) return { enabled: false, reason: "агенту пишет не только владелец" };
  return { enabled: true, reason: "пишет только владелец" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const ownerId = String(readTotpConfig(process.env)?.ownerUserId ?? "");
  const result = computerAccess({ snapshot: process.env.TELEGRAM_APPROVED_ACCESS, ownerId, staticMode: process.env.TELEGRAM_ACCESS_MODE === "static" });
  process.stdout.write(`${JSON.stringify({ ...result, ownerId: result.enabled ? ownerId : "" }).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`);
}
