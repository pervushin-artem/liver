// Проверки моста Codex при старте — с проблемами словами (по-русски), а не ключами словаря: так о них
// пишет журнал моста.

import { checkIsolation, issueText } from "../../codex-bridge/sandbox-profile.mjs";
import { checkWriteLimits } from "../../codex-bridge/state-safety.mjs";

export async function verifyIsolation(options) {
  const { ok, checked, issues } = await checkIsolation(options);
  return { ok, checked, problems: issues.map((item) => issueText(item)) };
}

export const verifyWriteLimits = async (options) => (await checkWriteLimits(options)).map((item) => issueText(item));
