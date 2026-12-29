// Связка планировщика пробуждений (schedule-runner.mjs) с мостом: тик раз в 30 с, пробуждение — ход владельца под отметкой в state.json, отчёт об оборванных.
import { nextRun } from "../console-core/cron-schedule.mjs";
import { serviceText } from "../console-core/service-text.mjs";
import { late } from "../console-core/wiring.mjs";
import { say, tr } from "./bridge-texts.mjs";
import { formatError } from "./bridge-util.mjs";
import { runScheduleTick } from "./schedule-runner.mjs";

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createScheduleGlue(bridge) {
  const { runtime, scheduleStore, scheduleTimezone, state } = bridge;
  const { acceptInput, ownerChat, pumpInputs, runLifecycleTransition, saveState, sendText } = late(bridge, "мост Codex");

  const SCHEDULE_TICK_MS = 30_000;

  const scheduleTickTasks = new Set();

  // Планировщик пробуждений живёт в schedule-runner.mjs (там же обоснование выноса):
  // мост даёт ему настоящие эффекты — открыть ход и написать оператору.
  async function runBridgeScheduleTick() {
    if (runtime.stopping) return;
    pumpInputs(); // запасной путь: прошлый запуск очереди мог сорваться на записи состояния
    await runScheduleTick({
      store: scheduleStore,
      now: new Date(),
      timezone: scheduleTimezone,
      nextRun,
      // Тот же путь, что у сообщения из Telegram: новый ход в том же thread, с тем же
      // workspace, и финальный ответ агента уйдёт оператору в чат — отчёт без отдельного
      // инструмента, как и просил агент.
      wake: ({ kind, id, prompt }) => runLifecycleTransition(
        () => dispatchScheduledWake({ kind, id, prompt }),
      ),
      notifyOperator: (text) => (ownerChat() ? sendText(ownerChat(), serviceText(text, tr)) : console.warn(`[schedule] ${text}`)),
      log: (message) => console.log(`[schedule] ${message}`),
      logError: (message) => console.error(`[schedule] ${message}`),
    });
  }

  function startScheduleTimer() {
    if (runtime.scheduleTimer) return;
    runtime.scheduleTimer = setInterval(() => {
      trackScheduleTick();
    }, SCHEDULE_TICK_MS);
    // unref: таймер не должен держать процесс живым сам по себе — мост завершается по
    // своей команде остановки, а не «когда-нибудь потом».
    runtime.scheduleTimer.unref?.();
    console.log(`[schedule] планировщик запущен, тик раз в ${SCHEDULE_TICK_MS / 1000} с`);
  }

  function trackScheduleTick() {
    const task = runBridgeScheduleTick();
    scheduleTickTasks.add(task);
    void task
      .catch((error) => console.error(`[schedule] ${formatError(error)}`))
      .finally(() => scheduleTickTasks.delete(task));
    return task;
  }

  async function waitForScheduleTicks() {
    while (scheduleTickTasks.size) {
      await Promise.allSettled([...scheduleTickTasks]);
    }
  }

  async function dispatchScheduledWake({ kind, id, prompt }) {
    const dispatchId = `${kind}:${id}`;
    if (!state.pendingScheduleDispatchIds.includes(dispatchId)) {
      state.pendingScheduleDispatchIds = [...state.pendingScheduleDispatchIds, dispatchId];
    }
    // Repeat the save even when a prior in-memory attempt already inserted the
    // marker: that earlier write may be exactly the operation that failed.
    await saveState();

    let accepted = false;
    try {
      // Пробуждение — ход владельца в его личке. Лички нет (агент только для групп) — некуда.
      const chat = ownerChat();
      if (!chat) {
        console.error(`[schedule] пробуждение ${dispatchId} пропущено: у агента нет лички владельца`);
        accepted = true;
        return;
      }
      await acceptInput(
        chat,
        `schedule-${kind}-${id}`,
        [{ type: "text", text: prompt }],
        { scheduled: true },
      );
      accepted = true;
    } finally {
      // An exception may mean turn/start was accepted but its response or state
      // write was lost. Keep the marker in that ambiguous case; startup reports
      // it and the schedule dedupe lock prevents a blind second run.
      if (accepted) {
        state.pendingScheduleDispatchIds = state.pendingScheduleDispatchIds.filter(
          (value) => value !== dispatchId,
        );
        await saveState();
      }
    }
  }

  async function reportInterruptedScheduleDispatches() {
    if (!state.pendingScheduleDispatchIds.length) return;
    const dispatchIds = [...state.pendingScheduleDispatchIds];
    const text = say("codex.recover.schedule", { ids: dispatchIds.join(", ") });
    try {
      if (!ownerChat()) { console.warn(`[восстановление] ${text}`); } else await sendText(ownerChat(), text);
      state.pendingScheduleDispatchIds = state.pendingScheduleDispatchIds.filter(
        (value) => !dispatchIds.includes(value),
      );
      await saveState();
    } catch (error) {
      console.error(`[schedule dispatch recovery] ${formatError(error)}`);
    }
  }

  return {
    reportInterruptedScheduleDispatches, startScheduleTimer, waitForScheduleTicks,
  };
}
