// Числа присмотра за агентами (сон, подъёмы упавших, расписание, свежесть роутера, лимит) —
// supervisor-policy.json рядом. Тот же файл читает супервизор Windows (Get-SupervisorPolicy в
// panel/agent-status.ps1): копия числа в коде одной из служб разъехалась бы с другой молча.

import { readFileSync } from "node:fs";

import { stripBom } from "./fsutil.mjs";

const deepFreeze = (value) => {
  if (value && typeof value === "object") for (const inner of Object.values(Object.freeze(value))) deepFreeze(inner);
  return value;
};

/** Таблица целиком (только чтение). */
export const SUPERVISOR_POLICY = deepFreeze(JSON.parse(stripBom(readFileSync(new URL("./supervisor-policy.json", import.meta.url), "utf8"))));
