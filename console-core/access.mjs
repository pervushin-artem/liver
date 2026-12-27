// Редактор access.json Telegram-плагина Claude Code.
//
// Формат принадлежит плагину (claude-plugins-official/telegram, server.ts):
//   { dmPolicy: "pairing"|"allowlist"|"disabled", allowFrom: [id…],
//     groups: { "<chat_id>": { requireMention: bool, allowFrom: [id…] } },
//     pending: { … }, mentionPatterns?, ackReaction?, … }
//
// Правила записи:
// - неизвестные поля и `pending` (незавершённые привязки) СОХРАНЯЮТСЯ как есть;
// - запись атомарная и без BOM: на нечитаемом файле плагин откладывает его как
//   испорченный и начинает с пустого списка — агент перестаёт слушать всех;
// - без 2FA плагин перечитывает файл на каждом сообщении; с 2FA лаунчер ставит
//   ему TELEGRAM_ACCESS_MODE=static, и изменение действует со следующего запуска;
// - менять списки — через guard.mjs (changeAccessApproved): второй фактор и
//   одобренная копия; прямой updateAccess оставлен для тестов и переезда.
//
// БЕЗОПАСНОСТЬ. Каждый, кто попал в allowFrom (лички или группы), командует
// агентом с ЕГО полными правами. Ответ «yes xxxxx» текстом плагин принимает от
// любого допущенного отправителя, в том числе в группе, — то есть участник
// группы может одобрить агенту запуск инструмента. Поэтому группы — только с
// requireMention и с allowFrom из доверенных людей.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { engineOf } from "./engines.mjs";
import { writeFileAtomic, stripBom } from "./fsutil.mjs";
import { TextError, translator } from "./i18n.mjs";
import { normalizeGroupId, normalizeUserId } from "./ids.mjs";

export const DM_POLICIES = ["pairing", "allowlist", "disabled"];
// Мост Codex (codex-bridge/telegram-access.mjs) читает тот же формат, но умеет
// меньше плагина: только личку и только список допущенных. Спаривания у него нет
// (посторонний не получит кода), групп тоже (сообщения не из лички он отвергает).
export const CODEX_DM_POLICIES = engineOf("codex").dmPolicies;

export function accessPath(stateDir) {
  return join(stateDir, "access.json");
}

/** Пустой файл = дефолт плагина (у Codex — закрытый список). Нечитаемый — ошибка,
 *  а НЕ молчаливый дефолт: иначе первая же правка затёрла бы список, который
 *  просто не разобрался. */
export function readAccess(stateDir, { engine = "claude" } = {}) {
  const path = accessPath(stateDir);
  if (!existsSync(path)) return { dmPolicy: engineOf(engine).defaultDmPolicy, allowFrom: [], groups: {}, pending: {} };
  const parsed = JSON.parse(stripBom(readFileSync(path, "utf8")));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new TextError("registry.access.not_object", { path });
  return {
    ...parsed,
    dmPolicy: parsed.dmPolicy ?? "pairing",
    allowFrom: Array.isArray(parsed.allowFrom) ? parsed.allowFrom.map(String) : [],
    groups: parsed.groups && typeof parsed.groups === "object" ? parsed.groups : {},
    pending: parsed.pending && typeof parsed.pending === "object" ? parsed.pending : {},
  };
}

export function writeAccess(stateDir, access) {
  if (!DM_POLICIES.includes(access.dmPolicy)) throw new TextError("registry.access.unknown_dm_policy", { policy: access.dmPolicy });
  writeFileAtomic(accessPath(stateDir), `${JSON.stringify(access, null, 2)}\n`);
}

// Чистые преобразования: тестируются без диска, на диск попадают через update().

export function withAllowedUser(access, userId) {
  const id = normalizeUserId(userId);
  if (access.allowFrom.includes(id)) return access;
  return { ...access, allowFrom: [...access.allowFrom, id] };
}

export function withoutAllowedUser(access, userId) {
  const id = String(userId).trim();
  return { ...access, allowFrom: access.allowFrom.filter((x) => x !== id) };
}

export function withDmPolicy(access, policy) {
  if (!DM_POLICIES.includes(policy)) throw new TextError("registry.access.unknown_dm_policy", { policy });
  return { ...access, dmPolicy: policy };
}

/** allowFrom группы по умолчанию — те же люди, что допущены в личку. Пустой
 *  список группы у плагина значит «любой участник», поэтому подставляем явно.
 *  У УЖЕ заведённой группы список без явного нового сохраняется: правка одного
 *  «по упоминанию» не должна молча заменить подобранный список группы списком
 *  лички (а тот бывает шире). */
export function withGroup(access, chatId, { requireMention = true, allowFrom } = {}) {
  const id = normalizeGroupId(chatId);
  const previous = access.groups[id] && typeof access.groups[id] === "object" ? access.groups[id] : {};
  const kept = Array.isArray(previous.allowFrom) && previous.allowFrom.length ? previous.allowFrom : access.allowFrom;
  const members = (allowFrom === undefined ? kept : allowFrom).map(normalizeUserId);
  return {
    ...access,
    groups: { ...access.groups, [id]: { ...previous, requireMention: Boolean(requireMention), allowFrom: members } },
  };
}

export function withoutGroup(access, chatId) {
  const groups = { ...access.groups };
  delete groups[String(chatId).trim()];
  return { ...access, groups };
}

/** Что движок агента не поддерживает — исключением, а не молча записанным
 *  правилом, которое мост проигнорировал бы. */
export function checkAccessForEngine(engine, access) {
  const caps = engineOf(engine);
  // Движок без спаривания (Codex) знает только свои политики лички; прочие проверяет writeAccess.
  if (!caps.pairing && !caps.dmPolicies.includes(access.dmPolicy)) {
    throw new TextError("registry.access.codex_no_pairing");
  }
  // Таблица движков: групп у движка может не быть — отказ общим ключом, а не молча записанное.
  if (!caps.groups && Object.keys(access.groups ?? {}).length) throw new TextError("registry.access.engine_no_groups", { engine: caps.label });
  // Слабая модель (local): в группе, где писать может любой участник, её уговорит кто угодно.
  // Группа — только со списком тех, кто может ей писать (мост тоже не слушает открытую).
  if (caps.trust === "weak") {
    for (const [id, group] of Object.entries(access.groups ?? {})) {
      if (!Array.isArray(group?.allowFrom) || group.allowFrom.length === 0) throw new TextError("registry.access.weak_open_group", { id });
    }
  }
}

/** Прочитать — преобразовать — записать атомарно. */
export function updateAccess(stateDir, transform, { engine = "claude" } = {}) {
  const next = transform(readAccess(stateDir, { engine }));
  checkAccessForEngine(engine, next);
  writeAccess(stateDir, next);
  return next;
}

/**
 * Пояснения о доступе: { text, risk }. risk — настоящий риск, ради которого зовут
 * человека в полосу «Требуют внимания». Остальное — пояснения к осознанным режимам
 * (группа по белому списку, группа без упоминания, несколько людей в личке): владелец
 * включил их кодом, и светиться ошибкой они не должны — иначе каждый агент в группе
 * навсегда стоял бы в «Требуют внимания» (09.11.2026). Риск один: группа с пустым
 * списком допущенных — командовать агентом может любой её участник.
 */
function accessNotes(access, t, { engine } = {}) {
  const notes = [];
  if (access.allowFrom.length > 1) {
    notes.push({ risk: false, text: t("registry.access.note_many_dm", { count: access.allowFrom.length }) });
  }
  for (const [id, group] of Object.entries(access.groups)) {
    if (group?.requireMention === false) {
      notes.push({ risk: false, text: t("registry.access.note_no_mention", { id }) });
    }
    if (!Array.isArray(group?.allowFrom) || group.allowFrom.length === 0) {
      notes.push({ risk: true, text: t("registry.access.risk_open_group", { id }) });
    }
  }
  // Что значит группа для подтверждений — по движку (engines.json, groupTextApprovals): плагин
  // Claude принимает «yes <код>» от любого допущенного; у моста Codex подтверждений в чате нет,
  // и риск другой — допущенный участник просит агента о том же, что и владелец.
  if (Object.keys(access.groups).length > 0) {
    const key = engineOf(engine).groupTextApprovals ? "registry.access.note_group_approve" : "registry.access.note_group_requests";
    notes.push({ risk: false, text: t(key) });
  }
  return notes;
}

/** Все пояснения для страницы агента — последствиями, а не фактами. t — язык (по умолчанию русский), engine — движок агента (по умолчанию Claude). */
export function accessWarnings(access, t = translator("ru"), { engine } = {}) {
  return accessNotes(access, t, { engine }).map((n) => n.text);
}

/** Только риски — для полосы «Требуют внимания» и красной подсветки. */
export function accessRisks(access, t = translator("ru"), { engine } = {}) {
  return accessNotes(access, t, { engine }).filter((n) => n.risk).map((n) => n.text);
}
