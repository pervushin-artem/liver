// Личка владельца у агента: кому панель пишет сама (копии писем агентов, agent-mail-copy.mjs;
// передача при смене движка, engine-switch.mjs) и кому подвластны команды панели из Telegram
// (telegram-command-base.mjs). Отдельным модулем: его грузит и плагин Claude под bun, а модуль писем
// тянет за собой таймеры и всю почту.
import { guardKindOf } from "./engines.mjs";
import { getApproval, isEnrolled, readProjection, readTotpConfig } from "./guard.mjs";

/**
 * Личка владельца у этого агента; "" — показывать некому. С 2FA список людей — только
 * одобренный кодом. Владелец в панели не назван — им считается единственный человек списка.
 */
export function ownerChatOf(agent, env = process.env) {
  const kind = guardKindOf(agent.engine);
  let projection;
  if (isEnrolled(env)) {
    const approval = getApproval(env, kind, agent.id);
    projection = approval?.valid ? approval.projection : null;
  } else ({ projection } = readProjection(kind, agent.id, { env }));
  const people = (projection?.allowFrom ?? []).map(String);
  const owner = String(readTotpConfig(env)?.ownerUserId ?? "");
  if (owner) return people.includes(owner) ? owner : "";
  return people.length === 1 && /^\d+$/.test(people[0]) ? people[0] : "";
}
