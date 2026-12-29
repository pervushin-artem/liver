// «В резерв» — секретарь выключен намеренно и держится про запас (docs/ЭКСПЛУАТАЦИЯ.md).
// Решение — отметка operator-stop.json в его каталоге, та же, что ставит «Остановить»:
// с ней служба не поднимает секретаря ни при своём старте, ни правилами перезапуска, а
// строка — «в резерве». Снимает отметку «Запустить» («Вернуть из резерва» в веб-панели).
// Та же команда супервизора Windows — Invoke-SecretaryReserve в panel/secretary-watch.ps1.

/**
 * Исполнить «В резерв». alive — процесс секретаря жив; reserved — отметка уже стоит;
 * stop() — «Остановить» службы (гасит живого или упавшего и ставит отметку); answer(ok, ключ,
 * подстановки) — ответ команды на языке панели. Только секретарь: агенты Claude и Codex и так
 * спят, пока им не пишут.
 */
export async function reserveSecretary(agent, { alive, reserved, stop, answer }) {
  if (agent?.kind !== "secretary") return answer(false, "ps.action.reserve_secretary_only");
  if (!alive && reserved) return answer(false, "ps.action.reserve_already", { name: agent.key });
  const stopped = await stop();
  return stopped.ok ? answer(true, "ps.action.reserve_done", { name: agent.key }) : stopped;
}
