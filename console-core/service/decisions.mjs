// Что решил владелец для службы агентов (service.mjs): кого держать запущенным и кто спит —
// <каталог консоли>/service.json; секретарь — пока нет operator-stop.json в его каталоге
// («в резерве», как на Windows). Решение на диске: перезапуск службы и машины его не меняет.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import { readJsonOptional, writeFileAtomic } from "../fsutil.mjs";

/** wantedFile — service.json; watch — присмотр за сном (sleep.mjs): решение человека его сбрасывает. */
export function createDecisions({ wantedFile, now, watch }) {
  const stopMarker = (agent) => join(agent.stateDir, "operator-stop.json");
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
    return agent.kind === "secretary" ? !existsSync(stopMarker(agent)) : keys.has(agent.key);
  }
  function setWanted(agent, wanted) {
    if (agent.kind === "secretary") {
      if (wanted) rmSync(stopMarker(agent), { force: true });
      else writeFileAtomic(stopMarker(agent), JSON.stringify({ stoppedAt: new Date(now()).toISOString(), by: "operator" }));
      return;
    }
    const decisions = readDecisions();
    if (wanted) decisions.wanted.add(agent.key); else decisions.wanted.delete(agent.key);
    decisions.sleeping.delete(agent.key); // любое решение человека отменяет сон
    writeDecisions(decisions);
    watch.forget(agent.key);
  }
  function setSleeping(agent, sleeping) {
    const decisions = readDecisions();
    if (sleeping) decisions.sleeping.add(agent.key); else decisions.sleeping.delete(agent.key);
    writeDecisions(decisions);
  }

  return { readDecisions, writeDecisions, wantedKeys, isWanted, setWanted, setSleeping };
}
