// Профиль инструментов чата: full или restricted (docs/ЧАТЫ.md, «Профили инструментов»).
//
// По умолчанию full — только у лички владельца (владелец — id из 2FA), у всех остальных
// чатов restricted: без команд и кода, файлы только в папке проекта, запись только в свою
// память. Расширить профиль чата можно файлом
// %AGENT_CONSOLE_HOME%\agents\<агент>\chats.json — он под охраной 2FA (вид claude-chats
// в console-core/guard.mjs): расширение без кода лаунчер откатывает к одобренному.
// Роутер читает файл ОДИН раз при старте, уже сверенный лаунчером.

import { join } from "node:path";

import { readJsonOrDefault } from "../console-core/fsutil.mjs";
import { isChatKey } from "../console-core/telegram-gate.mjs";

export const PROFILES = ["full", "restricted"];

export function profilesFile(consoleHome, agentId) {
  return join(consoleHome, "agents", agentId, "chats.json");
}

/** { ключ: профиль } из chats.json; неизвестные ключи и значения отбрасываются. */
export function readProfiles(consoleHome, agentId) {
  const raw = readJsonOrDefault(profilesFile(consoleHome, agentId), null);
  const out = {};
  const chats = raw?.chats && typeof raw.chats === "object" ? raw.chats : {};
  for (const [key, v] of Object.entries(chats)) {
    if (isChatKey(key) && PROFILES.includes(v?.profile)) out[key] = v.profile;
  }
  return out;
}

export function profileFor(key, { ownerId = "", profiles = {} } = {}) {
  if (PROFILES.includes(profiles[key])) return profiles[key];
  return ownerId && key === `dm-${ownerId}` ? "full" : "restricted";
}
