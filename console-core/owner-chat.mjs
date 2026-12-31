// Личка владельца у агента: кому панель пишет сама (копии писем агентов, agent-mail-copy.mjs;
// передача при смене движка, engine-switch.mjs) и кому подвластны команды панели из Telegram
// (telegram-command-base.mjs). Отдельным модулем: его грузит и плагин Claude под bun, а модуль писем
// тянет за собой таймеры и всю почту.
import { guardKindOf } from "./engines.mjs";
import { getApproval, guardRemnants, isEnrolled, readProjection, readTotpConfig } from "./guard.mjs";

/**
 * Список доступа, которому можно верить: с 2FA — только одобренный кодом, без неё — файл. Файлы
 * 2FA удалены, а следы остались — её выключили в обход (accessStatus, guard.mjs): верить нечему.
 */
function trustedProjection(kind, id, env) {
  if (isEnrolled(env)) {
    const approval = getApproval(env, kind, id);
    return approval?.valid ? approval.projection : null;
  }
  return guardRemnants(env) ? null : readProjection(kind, id, { env }).projection;
}

/**
 * Личка владельца у этого агента; "" — показывать некому. С 2FA список людей — только
 * одобренный кодом. Владелец в панели не назван — им считается единственный человек списка.
 */
export function ownerChatOf(agent, env = process.env) {
  const projection = trustedProjection(guardKindOf(agent.engine), agent.id, env);
  const people = (projection?.allowFrom ?? []).map(String);
  const owner = String(readTotpConfig(env)?.ownerUserId ?? "");
  if (owner) return people.includes(owner) ? owner : "";
  return people.length === 1 && /^\d+$/.test(people[0]) ? people[0] : "";
}

/** Личка оператора секретаря (id — имя его каталога); "" — не задана. Собеседники секретаря сюда не попадают. */
export function operatorChatOf(id, env = process.env) {
  const chat = String(trustedProjection("secretary", id, env)?.operatorChatId ?? "");
  return /^\d{1,20}$/.test(chat) ? chat : "";
}
