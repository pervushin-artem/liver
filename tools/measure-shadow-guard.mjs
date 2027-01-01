// Мир замера tools/measure-shadow.ps1: включить 2FA и одобрить доступ каждому — теми же функциями, что панель.
// Каталоги — из окружения (AGENT_CONSOLE_*), их задаёт замер; без них отказ: настоящую 2FA не трогаем.
import { accessStatus, approvalTarget, approveAccessVerified, beginEnrollment, confirmEnrollment, listGuardedAgents } from "../console-core/guard.mjs";
import { base32Decode, totp } from "../console-core/totp.mjs";

if (!process.env.AGENT_CONSOLE_HOME) throw new Error("AGENT_CONSOLE_HOME is not set");
const env = process.env;
confirmEnrollment(env, totp(base32Decode(beginEnrollment(env, { ownerUserId: "42" }).secret), Date.now() / 1000));
for (const { kind, id, dir } of listGuardedAgents(env)) {
  const target = approvalTarget(kind, id, { env, dir });
  if (target) approveAccessVerified(kind, id, { env, dir, expect: target.hash });
  const { state } = accessStatus(kind, id, { env, dir });
  if (state !== "approved") throw new Error(`${kind}:${id}: ${state}`);
}
