// Кто может писать агенту Codex.
//
// Агент из реестра панели: access.json в каталоге состояния, тот же формат, что у
// Telegram-плагина Claude, и правит его то же ядро (console-core/access.mjs).
// Файл перечитывается при изменении — как у плагина, перезапуск не нужен.
// Мост умеет меньше плагина: только личку и только список допущенных
// (dmPolicy "allowlist"; "disabled" — не слышит никого). Спаривания и групп нет.
//
// Агент старой схемы: один id из TELEGRAM_ALLOWED_USER_ID, как было.
//
// Нечитаемый файл — НИКОГО: молча вернуться к прежнему списку значило бы
// продолжать слушать человека, которого оператор только что убрал.

import { readFileSync, statSync } from "node:fs";

// staticMode — при включённой 2FA (лаунчер ставит CODEX_TELEGRAM_ACCESS_STATIC=1):
// файл не читается вовсе. Список — approved, строка JSON от лаунчера: ровно то, что он
// сверил с одобренным владельцем (console-core/guard.mjs, approved-access.mjs). Правка
// файла после сверки не действует до следующего запуска, а тот снова сверяет. Списка нет
// или он повреждён — никого. Разбор здесь: мост бывает скопирован без console-core.
function parseApproved(text) {
  try {
    const { dmPolicy, allowFrom } = JSON.parse(text);
    if (!Array.isArray(allowFrom)) return null;
    return { policy: dmPolicy === "disabled" ? "disabled" : "allowlist", allowFrom: allowFrom.filter((id) => typeof id === "string" && /^\d{1,20}$/.test(id)) };
  } catch {
    return null;
  }
}

export function createAccessGate({ accessFile = "", fallbackUserId = "", log = () => {}, staticMode = false, approved = "" } = {}) {
  const fixed = staticMode && accessFile ? parseApproved(approved) ?? { policy: "disabled", allowFrom: [] } : null;
  if (fixed && !parseApproved(approved)) log("одобренный список доступа не передан — никого");
  let cachedKey = null;
  let cached = { policy: "allowlist", allowFrom: [] };

  function load() {
    if (fixed) return fixed;
    if (!accessFile) return { policy: "allowlist", allowFrom: fallbackUserId ? [String(fallbackUserId)] : [] };
    let key;
    try {
      const info = statSync(accessFile);
      key = `${info.mtimeMs}:${info.size}`;
    } catch {
      return { policy: "disabled", allowFrom: [], problem: "access.json не найден" };
    }
    if (key === cachedKey) return cached;
    try {
      const raw = readFileSync(accessFile, "utf8").replace(/^﻿/, "");
      const parsed = JSON.parse(raw);
      const allowFrom = Array.isArray(parsed?.allowFrom) ? parsed.allowFrom.map(String).filter((id) => /^\d{1,20}$/.test(id)) : [];
      cached = { policy: parsed?.dmPolicy === "disabled" ? "disabled" : "allowlist", allowFrom };
      if (parsed?.dmPolicy && !["allowlist", "disabled"].includes(parsed.dmPolicy)) {
        log(`dmPolicy ${parsed.dmPolicy} мост не поддерживает — действует список допущенных`);
      }
    } catch (error) {
      cached = { policy: "disabled", allowFrom: [], problem: `access.json не читается: ${error.message}` };
      log(cached.problem);
    }
    cachedKey = key;
    return cached;
  }

  return {
    /** Пустит ли мост сообщение этого отправителя. */
    allows(senderId, chatType) {
      if (chatType !== "private") return false;
      const access = load();
      return access.policy === "allowlist" && access.allowFrom.includes(String(senderId));
    },
    /** Кому мост пишет сам (отчёты планировщика): первый допущенный. */
    primaryUserId() {
      return load().allowFrom[0] ?? "";
    },
  };
}
