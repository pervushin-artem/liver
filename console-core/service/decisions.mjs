// Что решил владелец для службы агентов (service.mjs): кого держать запущенным и кто спит —
// <каталог консоли>/service.json; секретарь — пока нет отметки «остановлен
// человеком» (operator-stop.mjs). Решение на диске: перезапуск службы и машины его не меняет.
import { readJsonOptional, writeFileAtomic } from "../fsutil.mjs";
import { clearStopped, markStopped, stoppedAt } from "../operator-stop.mjs";

/** wantedFile — service.json; watch — присмотр за сном (sleep.mjs): решение человека его сбрасывает. */
export function createDecisions({ wantedFile, now, watch, log }) {
  // Не прочитался — исключение: пустой список молча оставил бы всех агентов лежать.
  function readDecisions() {
    const saved = readJsonOptional(wantedFile) ?? {};
    return { wanted: new Set(saved.wanted ?? []), sleeping: new Set(saved.sleeping ?? []), sleepEnabled: saved.sleepEnabled !== false };
  }
  function writeDecisions({ wanted, sleeping, sleepEnabled }) {
    writeFileAtomic(wantedFile, `${JSON.stringify({ version: 1, wanted: [...wanted].sort(), sleeping: [...sleeping].sort(), sleepEnabled }, null, 2)}\n`);
  }
  const wantedKeys = () => readDecisions().wanted;
  function isWanted(agent, keys) {
    return agent.kind === "secretary" ? stoppedAt(agent) === null : keys.has(agent.key);
  }
  function setWanted(agent, wanted) {
    if (wanted) clearStopped(agent);
    if (agent.kind === "secretary") {
      if (!wanted) markStopped(agent, now());
      return;
    }
    const decisions = readDecisions();
    if (wanted) decisions.wanted.add(agent.key); else decisions.wanted.delete(agent.key);
    decisions.sleeping.delete(agent.key); // любое решение человека отменяет сон
    writeDecisions(decisions);
    watch.forget(agent.key);
  }
  /** Держать лежащими (Claude, Codex): спят, а решение человека (byOwner) ещё и удерживает от принятой раньше работы. */
  function holdDown(agents, byOwner) {
    if (!agents.length) return;
    const decisions = readDecisions();
    for (const { key } of agents) {
      decisions.wanted.add(key);
      decisions.sleeping.add(key);
      watch.forget(key);
    }
    writeDecisions(decisions);
    if (!byOwner) return;
    for (const agent of agents) {
      // Отметка не записалась — не повод не останавливать: агент ляжет, но принятая раньше работа его поднимет.
      try { markStopped(agent, now()); } catch (error) { log(`${agent.key}: отметка «остановлен» не записана: ${error.message}`); }
    }
  }
  /** Сон и пробуждение — решение службы, а не человека: отметка «остановлен» при них не остаётся. */
  function setSleeping(agent, sleeping) {
    clearStopped(agent);
    const decisions = readDecisions();
    if (sleeping) decisions.sleeping.add(agent.key); else decisions.sleeping.delete(agent.key);
    writeDecisions(decisions);
  }

  return { readDecisions, writeDecisions, wantedKeys, isWanted, setWanted, holdDown, setSleeping };
}
