// Событие таймера, которое слушатель сессии не забрал, — вводом в консоль простаивающего агента
// Claude общего режима (service.mjs), как у консольной панели Windows: захват, ввод, квитанция
// и отметка, повтор с паузой и журнал один раз на набор.
import { createRetryGate } from "../console-retry.mjs";
import { CONSOLE_READY_MS } from "../durable-schedule.mjs";
import { sessionName } from "../platform/consoles.mjs";
import { takesInput } from "../session-helpers.mjs";
import { harnessOf } from "./fleet.mjs";

/** Набирают событие только общей сессии без своего хода: строка смешалась бы с ним, а у роутера чатов консоли для ввода нет. */
export const typesTimerInto = (row) => Boolean(row && harnessOf(row.agent) === "claude" && row.agent.shared && row.pid && takesInput(row));

/** Зависимости — службы: таймеры, журнал неполадок, ввод в консоль, начало процесса строки. */
export function createTimerInput({ env, timers, problems, logText, now, notify, log, typeInto, processStart }) {
  /**
   * Как консольная панель Windows: событие таймера, которое слушатель сессии не забрал, —
   * вводом в консоль общего режима, и только простаивающему (строка смешалась бы с ходом).
   * Только что поднятому (разбуженному этим же таймером) — когда экран claude встал, как у
   * расписания: набранное в поднимающийся экран пропало бы, а событие уже считалось бы
   * доставленным. Отметка — только после ввода.
   *
   * Одно событие — один доставщик (timers.mjs claimConsole): события захватываются до ввода,
   * и слушатель, оживший посреди него, их не берёт. Набранное помечается в самом событии —
   * второй раз его не набирают и после перезапуска службы, в каком бы наборе оно ни оказалось,
   * а не записанную отметку «доставлено» повторяет следующий проход (stale.typed).
   *
   * Неудача захвата, ввода или отметки — как у супервизора Windows: в журнал один раз на
   * набор и вид сбоя (problems), повтор — с растущей паузой (console-retry.mjs). Ключ набора —
   * агент и его события, как Get-TimerInputKey; темы журнала — те же, что у Windows.
   */
  // Набрано, а квитанция в событии не записалась (хранилище занято): помним здесь, пока
  // квитанция или отметка не запишется, — иначе захват протух бы и событие набралось снова.
  // «агент|событие»; снимается, когда событие ушло из ящика.
  const unmarked = new Set();
  const timerRetries = createRetryGate();
  const timerInputKey = (agent, ids) => `timer|${agent}|${[...ids].sort().join(",")}`;
  // Отметка — своя пауза: её неудача не должна откладывать ввод нового набора и наоборот.
  const markRetryKey = (key) => `mark|${key}`;
  /** Отметить набранное доставленным; не вышло — в журнал один раз, повтор с паузой. */
  function saveTimerMark(agent, ids, key) {
    try { timers.delivered(agent, ids, env); }
    catch (error) {
      problems.report(`timer-mark:${key}`, "ps.log.timer_mark_failed", logText("ps.log.timer_mark_failed", { bot: agent, error: error.message }));
      timerRetries.fail(markRetryKey(key), now());
      return false;
    }
    timerRetries.ok(markRetryKey(key));
    problems.clear(`timer-mark:${key}`);
    problems.clear(`timer-receipt:${key}`);
    return true;
  }
  /** Пометка «набрано» в событиях; не вышло — помним набранное в памяти (unmarked). */
  function saveTimerTyped(agent, ids, key) {
    try { timers.typed(agent, ids, env, now()); return true; }
    catch (error) {
      for (const id of ids) unmarked.add(`${agent}|${id}`);
      problems.report(`timer-receipt:${key}`, "ps.log.timer_typed_failed", logText("ps.log.timer_typed_failed", { bot: agent, error: error.message }));
      return false;
    }
  }
  function injectStale(rows) {
    let stale = [];
    try { stale = timers.stale?.(env, now()) ?? []; problems.clear("timer-stale"); }
    catch (error) {
      // Ящик не прочитан — паузы и память о наборах не трогаем: ничего не изменилось.
      problems.report("timer-stale", "failed", `таймеры, недоставленные: ${error.message}`);
      return;
    }
    const inbox = new Set(stale.flatMap((item) => [...item.eventIds, ...(item.typed ?? []), ...(item.pending ?? [])].map((id) => `${item.agent}|${id}`)));
    for (const key of unmarked) if (!inbox.has(key)) unmarked.delete(key);
    for (const item of stale) {
      const remembered = [...item.eventIds, ...(item.pending ?? [])].filter((id) => unmarked.has(`${item.agent}|${id}`));
      const typed = [...(item.typed ?? []), ...remembered];
      if (typed.length) {
        const key = timerInputKey(item.agent, typed);
        if (timerRetries.ready(markRetryKey(key), now())) {
          if (remembered.length) saveTimerTyped(item.agent, remembered, key);
          saveTimerMark(item.agent, typed, key);
        }
      }
      // Строка несёт все свободные события разом: пока набранное не отмечено, новые ждут.
      if (!item.eventIds.length || remembered.length) continue;
      const row = rows.find((r) => harnessOf(r.agent) === "claude" && r.agent.name === item.agent);
      if (!typesTimerInto(row)) continue;
      const since = processStart(row);
      if (since === null || now() - since < CONSOLE_READY_MS) continue;
      const key = timerInputKey(item.agent, item.eventIds);
      if (!timerRetries.ready(key, now())) continue;
      const bot = row.agent.name;
      let claimed;
      try { claimed = timers.claim(item.agent, item.eventIds, env, now()); }
      catch (error) {
        // Ядро не ответило: набор ждёт повтора, а не выбрасывается.
        problems.report(`timer-claim:${key}`, "ps.log.timer_claim_failed", logText("ps.log.timer_claim_failed", { bot, error: error.message }));
        timerRetries.fail(key, now());
        continue;
      }
      problems.clear(`timer-claim:${key}`);
      if (!claimed) continue;   // забрал слушатель или ввод уже идёт
      try { typeInto(sessionName(row.agent.name), item.prompt); }
      catch (error) {
        problems.report(`console-input:${key}`, "ps.log.console_type_failed", logText("ps.log.console_type_failed", { bot, error: error.message }));
        timerRetries.fail(key, now());
        try { timers.release(item.agent, item.eventIds, env, now()); problems.clear(`timer-release:${key}`); }
        catch (releaseError) { problems.report(`timer-release:${key}`, "ps.log.timer_release_failed", logText("ps.log.timer_release_failed", { bot, error: releaseError.message })); }
        continue;
      }
      timerRetries.ok(key);
      problems.clear(`console-input:${key}`);
      // Набрано. Квитанция в событиях — раньше отметки: не запишется отметка, второй раз не наберём.
      saveTimerTyped(item.agent, item.eventIds, key);
      if (saveTimerMark(item.agent, item.eventIds, key)) {
        notify("ps.notice.timers.injected", { bot });
        log(`${row.agent.key}: таймер доставлен вводом в консоль`);
      }
    }
    // Набор, событий которого в ящике больше нет (доставлены, забрал слушатель, сдались), —
    // паузу и темы журнала забыть: память не растёт. Набор, который на этом проходе просто не
    // пробовали (агент занят, поднимается, захват ещё не протух), помнится — и пауза, и строка
    // журнала, иначе первый же свободный проход записал бы ту же неудачу снова.
    const waiting = (key) => {
      const [, agent, ids = ""] = key.slice(key.indexOf("timer|")).split("|");
      return ids.split(",").every((id) => inbox.has(`${agent}|${id}`));
    };
    timerRetries.retain(waiting);
    problems.retain((topic) => !topic.includes(":timer|") || waiting(topic));
  }

  return { injectStale };
}
