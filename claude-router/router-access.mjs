// Кто владелец, кто допущен и профили чатов роутера (router.mjs — корень сборки).
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { stripBom, writeFileAtomic } from "../console-core/fsutil.mjs";
import { APPROVED_ACCESS, APPROVED_CHATS, readApproved } from "../console-core/approved-access.mjs";
import { isChatKey, normalizeAccess, staticSnapshot } from "../console-core/telegram-gate.mjs";
import { isEnrolled, readTotpConfig } from "../console-core/guard.mjs";
import { readProfiles } from "./chat-profiles.mjs";

/** Зависимости — из объекта роутера: значения сразу. */
export function createRouterAccess(router) {
  const { spec, env, stateDir, consoleHome, agentId, log } = router;
  // Владелец — Telegram id из 2FA, и только оттуда: файл спецификации пишет лаунчер, но
  // доверять ему право «кто владелец» значило бы отдать профиль full любому, кто может
  // этот файл подменить. Без 2FA владельца нет. Подмена — только в тестах.
  const genv = { ...env, AGENT_CONSOLE_HOME: consoleHome };
  const testMode = env.AGENT_CONSOLE_TEST === "1";
  const enrolled = testMode && spec.guardEnrolled !== undefined ? spec.guardEnrolled === true : isEnrolled(genv);
  const rawOwner = testMode && spec.ownerUserId !== undefined ? spec.ownerUserId : (enrolled ? readTotpConfig(genv)?.ownerUserId : "");
  const ownerId = /^\d{1,20}$/.test(String(rawOwner ?? "")) ? String(rawOwner) : "";
  const ownerKey = ownerId ? `dm-${ownerId}` : "";
  const staticAccess = spec.accessStatic === true || env.TELEGRAM_ACCESS_MODE === "static";
  const accessFile = join(stateDir, "access.json");
  const readAccessFile = () => {
    try { return normalizeAccess(JSON.parse(stripBom(readFileSync(accessFile, "utf8")))); }
    catch (e) { if (e.code === "ENOENT") return normalizeAccess({}); log.error("access.json не читается — никого"); return normalizeAccess({ dmPolicy: "disabled" }); }
  };
  // Кто допущен — из сверки лаунчера, а не из файла: его могли поправить после неё.
  function approvedAccess() {
    const approved = readApproved(APPROVED_ACCESS, env);
    if (!approved) log.error("одобренный список доступа не передан — никого");
    return normalizeAccess({ ...readAccessFile(), ...(approved ?? { dmPolicy: "disabled", allowFrom: [], groups: {} }) });
  }
  const bootAccess = staticAccess ? staticSnapshot(approvedAccess()) : null;
  const loadAccess = () => bootAccess ? JSON.parse(JSON.stringify(bootAccess)) : readAccessFile();
  const saveAccess = (a) => { if (!staticAccess) writeFileAtomic(accessFile, `${JSON.stringify(a, null, 2)}\n`); };
  // Профили чатов — снимок при старте, и только под 2FA: без неё расширение профиля
  // ничем не охраняется, и действует умолчание (full — только личка владельца).
  // full — только из сверки; restricted из файла только сужает и в одобрение не входит.
  function approvedProfiles() {
    const out = Object.fromEntries(Object.entries(readProfiles(consoleHome, agentId)).filter(([, profile]) => profile === "restricted"));
    const { full } = readApproved(APPROVED_CHATS, env) ?? {};
    for (const key of Array.isArray(full) ? full : []) if (isChatKey(key)) out[key] = "full";
    return out;
  }
  const profileSnapshot = enrolled ? approvedProfiles() : {};
  const profiles = () => profileSnapshot;

  return { genv, ownerId, ownerKey, loadAccess, saveAccess, profiles };
}
