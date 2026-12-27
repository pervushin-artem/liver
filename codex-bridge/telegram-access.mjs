// Кто может писать агенту под мостом Codex (codex, deepseek, local).
//
// Агент из реестра панели: access.json в каталоге состояния, тот же формат, что у
// Telegram-плагина Claude, и правит его то же ядро (console-core/access.mjs).
// Файл перечитывается при изменении — как у плагина, перезапуск не нужен.
// Решение по сообщению — правило плагина один в один (gateMessage, console-core/telegram-gate.mjs):
// личка — по списку допущенных, группа — по своей записи groups (allowFrom, requireMention,
// mentionPatterns, ответ на сообщение бота — упоминание). Спаривания у моста нет: dmPolicy
// "allowlist" или "disabled" (не слышит никого).
//
// Агент на слабой модели (openGroups: false, движок local): группа без списка допущенных —
// писать в неё может любой участник — не слушается вовсе, и писать туда мост не станет.
//
// Агент старой схемы: один id из TELEGRAM_ALLOWED_USER_ID, только личка, как было.
//
// Нечитаемый файл — НИКОГО: молча вернуться к прежнему списку значило бы
// продолжать слушать человека, которого оператор только что убрал.

import { readFileSync, statSync } from "node:fs";

import { chatAllowed, gateMessage, normalizeAccess } from "../console-core/telegram-gate.mjs";

const ID_RE = /^\d{1,20}$/;
const GROUP_RE = /^-\d{1,20}$/;
const NOBODY = Object.freeze({ policy: "disabled", allowFrom: [], groups: {}, mentionPatterns: [] });

/** Разобранный список: личка, группы и шаблоны упоминаний; неверные записи отброшены. */
function parseAccess(parsed) {
  if (!parsed || typeof parsed !== "object") return null;
  const ids = (list) => (Array.isArray(list) ? list.map(String).filter((id) => ID_RE.test(id)) : []);
  const groups = {};
  for (const [id, group] of Object.entries(parsed.groups && typeof parsed.groups === "object" ? parsed.groups : {})) {
    if (!GROUP_RE.test(id) || !group || typeof group !== "object") continue;
    groups[id] = { requireMention: group.requireMention !== false, allowFrom: ids(group.allowFrom) };
  }
  return {
    policy: parsed.dmPolicy === "disabled" ? "disabled" : "allowlist",
    allowFrom: ids(parsed.allowFrom),
    groups,
    mentionPatterns: Array.isArray(parsed.mentionPatterns) ? parsed.mentionPatterns.filter((p) => typeof p === "string") : [],
  };
}

// staticMode — при включённой 2FA (лаунчер ставит CODEX_TELEGRAM_ACCESS_STATIC=1):
// файл не читается вовсе. Список — approved, строка JSON от лаунчера: ровно то, что он
// сверил с одобренным владельцем (console-core/guard.mjs, approved-access.mjs). Правка
// файла после сверки не действует до следующего запуска, а тот снова сверяет. Списка нет
// или он повреждён — никого.
function parseApproved(text) {
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed?.allowFrom) ? parseAccess(parsed) : null;
  } catch {
    return null;
  }
}

export function createAccessGate({ accessFile = "", fallbackUserId = "", log = () => {}, staticMode = false, approved = "", openGroups = true } = {}) {
  const fixed = staticMode && accessFile ? parseApproved(approved) ?? NOBODY : null;
  if (fixed && !parseApproved(approved)) log("одобренный список доступа не передан — никого");
  let cachedKey = null;
  let cached = NOBODY;
  let warnedOpen = new Set();

  function read() {
    if (fixed) return fixed;
    if (!accessFile) return { ...NOBODY, policy: "allowlist", allowFrom: fallbackUserId ? [String(fallbackUserId)] : [] };
    let key;
    try {
      const info = statSync(accessFile);
      key = `${info.mtimeMs}:${info.size}`;
    } catch {
      return { ...NOBODY, problem: "access.json не найден" };
    }
    if (key === cachedKey) return cached;
    try {
      const parsed = JSON.parse(readFileSync(accessFile, "utf8").replace(/^﻿/, ""));
      cached = parseAccess(parsed) ?? NOBODY;
      if (parsed?.dmPolicy && !["allowlist", "disabled"].includes(parsed.dmPolicy)) {
        log(`dmPolicy ${parsed.dmPolicy} мост не поддерживает — действует список допущенных`);
      }
    } catch (error) {
      cached = { ...NOBODY, problem: `access.json не читается: ${error.message}` };
      log(cached.problem);
    }
    cachedKey = key;
    warnedOpen = new Set();
    return cached;
  }

  /** Список с учётом слабой модели: открытые группы ей не достаются. */
  function load() {
    const access = read();
    if (openGroups) return access;
    const groups = {};
    for (const [id, group] of Object.entries(access.groups)) {
      if (group.allowFrom.length) groups[id] = group;
      else if (!warnedOpen.has(id)) {
        warnedOpen.add(id);
        log(`группа ${id} без списка допущенных — агент на слабой модели её не слушает`);
      }
    }
    return { ...access, groups };
  }

  /** Список в форме плагина — для правила gateMessage. */
  const pluginAccess = (access) => normalizeAccess({ dmPolicy: access.policy, allowFrom: access.allowFrom, groups: access.groups, mentionPatterns: access.mentionPatterns });

  return {
    /**
     * Допущен ли отправитель senderId в чате вида chatType (chatId — номер чата группы).
     * Для очереди и реакций: адресат (упоминание) здесь не важен, важно, может ли человек писать.
     */
    allows(senderId, chatType, chatId = senderId) {
      const access = load();
      if (access.policy !== "allowlist") return false;
      const sender = String(senderId);
      if (chatType === "private") return access.allowFrom.includes(sender);
      if (chatType !== "group" && chatType !== "supergroup") return false;
      const group = access.groups[String(chatId)];
      if (!group) return false;
      return group.allowFrom.length === 0 || group.allowFrom.includes(sender);
    },
    /** Решение по входящему сообщению — как у плагина: "deliver" или "drop". */
    gate(message, botUsername) {
      const access = load();
      if (access.policy !== "allowlist") return "drop";
      const verdict = gateMessage(pluginAccess(access), message, botUsername);
      return verdict.action === "deliver" ? "deliver" : "drop";
    },
    /** Можно ли писать в этот чат: только туда, откуда входящее было бы пропущено. */
    chatAllowed(chatId) {
      const access = load();
      return access.policy === "allowlist" && chatAllowed(pluginAccess(access), chatId);
    },
    /** Есть ли у группы запись в списке (для слабой модели — даже та, что ей не достаётся). */
    listsGroup(chatId) {
      return Object.hasOwn(read().groups, String(chatId));
    },
    /** Допущенные группы (номера чатов). */
    groupIds() {
      return Object.keys(load().groups);
    },
    /** Свои шаблоны упоминаний (mentionPatterns access.json). */
    mentionPatterns() {
      return load().mentionPatterns;
    },
    /** Кому мост пишет сам (отчёты планировщика): первый допущенный. */
    primaryUserId() {
      return read().allowFrom[0] ?? "";
    },
  };
}
