// Остановка моста: stop.request панели (drain или interrupt), сигналы, порядок выхода; переходы жизненного цикла — по одному.
import { existsSync, watch } from "node:fs";
import { unlink } from "node:fs/promises";
import { STOP_REQUEST_FILE, stopRequestReader } from "../console-core/stop-request.mjs";
import { late } from "../console-core/wiring.mjs";
import { formatError } from "./bridge-util.mjs";

/** Файл просьбы занят (антивирус): события о нём больше не будет — спросить ещё раз. */
const RETRY_MS = 1000;
/** «Остановить» ждёт начатую команду Telegram не дольше: через 25 с панель снимет процесс, а ещё останавливать ход. */
const COMMAND_STOP_MS = 3000;

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createShutdown(bridge) {
  const {
    inputQueue, pidFile, restart, runtime, slots, state, stateDir, stateWriter, stopRequestFile,
  } = bridge;
  const { anyActiveTurn, commandsSettled, rpc, waitForFinalizations, waitForIdle, waitForScheduleTicks } = late(bridge, "мост Codex");

  let controlWatcher = null;
  let takeStopRequest = null;

  let askInterrupt = () => {};
  const interruptAsked = new Promise((asked) => { askInterrupt = asked; });

  let lifecycleTransitionChain = Promise.resolve();

  // Слежение начинается до подъёма app-server: остановка во время запуска не ждёт его конца.
  function startControlWatcher() {
    controlWatcher = watch(stateDir, (_eventType, fileName) => {
      if (fileName && fileName.toString().toLowerCase() === STOP_REQUEST_FILE) checkStopRequest();
    });
    controlWatcher.on("error", (error) => console.warn(`[control] ${formatError(error)}`));
    takeStopRequest = stopRequestReader(stopRequestFile);
    checkStopRequest();
  }

  /** Просьба, положенная до слежения или пока оно начиналось (macOS), события не даёт — её ищут так. */
  function checkStopRequest() {
    const mode = takeStopRequest();
    if (mode) void requestShutdown("панель управления", mode);
    else if (existsSync(stopRequestFile)) setTimeout(checkStopRequest, RETRY_MS).unref();
  }

  // Two ways to stop, chosen by whoever writes stop.request (console-core/stop-request.mjs):
  // - "drain": stop admitting work, let an ALREADY ACCEPTED turn finish and deliver
  //   its answer. For stoppers that decided "the agent is idle" from outside — the
  //   panel's sleep: a message can be accepted between their
  //   idle check and the stop, and interrupting it would drop the operator's request.
  // - "interrupt": the operator pressed Stop. Interrupt the turn, wait for the
  //   app-server to persist tool output (otherwise resume fails with "Custom tool
  //   call output is missing"), suppress the half-done answer, exit. The panel
  //   force-kills after 25 s, so waiting out a long turn here would end in exactly
  //   the hard kill this handshake exists to avoid.
  function requestShutdown(reason, mode = "drain") {
    if (runtime.shutdownPromise) {
      // Сон уже дренирует, а оператор нажал «Остановить»: ждать долгий ход нельзя —
      // через 25 с панель добьёт процесс. Прерываем ход сейчас; дренаж увидит, что
      // ход кончился, и закончит остановку штатно.
      if (mode === "interrupt" && runtime.shutdownMode !== "interrupt") {
        runtime.shutdownMode = "interrupt";
        askInterrupt();
        void interruptForStop();
      }
      return runtime.shutdownPromise;
    }
    runtime.shutdownMode = mode;
    if (mode === "interrupt") askInterrupt();
    runtime.stopping = true;
    runtime.stop.abort();
    clearTimeout(restart.timer);
    restart.timer = null;
    if (runtime.scheduleTimer) {
      clearInterval(runtime.scheduleTimer);
      runtime.scheduleTimer = null;
    }
    if (runtime.chatTimer) {
      clearInterval(runtime.chatTimer);
      runtime.chatTimer = null;
    }
    runtime.shutdownPromise = (async () => {
      // A tick that entered schedule-store before `stopping` may still be about
      // to enqueue one or more accepted wakes. Drain it before taking the
      // lifecycle mutex, otherwise shutdown could overtake a later wake from the
      // same tick (or deadlock while holding the mutex it needs).
      await waitForScheduleTicks();
      await waitForCommands();
      await runLifecycleTransition(async () => {
        console.log(`\nОстанавливаю Telegram-мост (${reason})…`);

        const running = slots.active().filter((slot) => slot.activeTurn.id);
        if (running.length && runtime.shutdownMode === "interrupt") {
          await interruptForStop();
        } else if (runtime.shutdownMode !== "interrupt") {
          for (const slot of running) console.log(`[Codex] Жду естественного завершения принятого turn ${slot.activeTurn.id}…`);
          // A controlled rollout must not suppress or interrupt work accepted
          // before stop.request. New Telegram updates are left unacknowledged by
          // the stopped polling loop and will be picked up by the replacement.
          await drainInputsForStop();
        }

        // turn/completed means Codex finished, not that Telegram delivery finished.
        // Drain every started finalization before closing the app-server/process.
        await waitForFinalizations();
        await runtime.stateSaveChain.catch(() => {});
        // Запись, ждавшая повтора (файл был занят), — ещё раз перед выходом (state-file.mjs, flush).
        await Promise.all([stateWriter.flush(), slots.flush()]);

        controlWatcher?.close();
        await Promise.all([
          unlink(pidFile).catch(() => {}),
          unlink(stopRequestFile).catch(() => {}),
        ]);
        // Идущий подъём (запуск моста, подъём после сбоя) — дождаться: поднимающийся app-server
        // ходам ещё не виден, и без этого остался бы жить после выхода моста.
        await runtime.backendChain;
        await runtime.appServer?.stop();
        await runtime.panelServer?.close();
        await runtime.bridgeInstanceLease?.release();
        process.exit(0);
      });
    })();
    return runtime.shutdownPromise;
  }

  /** Начатая команда Telegram договаривает ответ; по «Остановить» — не дольше COMMAND_STOP_MS: об оборванной скажет новый запуск. */
  async function waitForCommands() {
    let timer = null;
    const limit = interruptAsked.then(() => new Promise((over) => { timer = setTimeout(() => over("limit"), COMMAND_STOP_MS); }));
    if (await Promise.race([commandsSettled(), limit]) === "limit") console.warn("[shutdown] команда Telegram не закончилась — останавливаюсь без неё");
    clearTimeout(timer);
  }

  // Сон: принятые сообщения из очереди выполняются до выключения — уснувшего агента она не
  // разбудит. «Остановить» посреди этого прерывает ход, а остаток ждёт следующего запуска.
  async function drainInputsForStop() {
    // Мост ещё поднимался: сам он ничего не принял, а очередь прежнего запуска ждёт следующего.
    if (runtime.starting) return;
    for (;;) {
      await waitForIdle();
      if (runtime.shutdownMode === "interrupt" || !state.queuedInputs.length) return;
      const before = state.queuedInputs.length;
      await inputQueue.drain().catch((error) => console.error(`[очередь] ${formatError(error)}`));
      // Нажали, пока ход только начинался: прервать его тогда было ещё нельзя.
      if (runtime.shutdownMode === "interrupt") await interruptForStop();
      else if (!anyActiveTurn() && state.queuedInputs.length >= before) return; // не сдвинулась — останется на диске
    }
  }

  /** «Остановить»: прервать идущие ходы всех слотов и дождаться, пока Codex сохранит историю. */
  async function interruptForStop() {
    const interrupted = slots.active().map((slot) => slot.activeTurn).filter((turn) => turn.id && !turn.stopInterrupted);
    if (!interrupted.length) return;
    try {
      await Promise.all(interrupted.map((turn) => {
        turn.stopInterrupted = true;
        turn.suppressDelivery = true;
        console.log(`[Codex] Прерываю активный turn ${turn.id} и жду сохранения истории…`);
        return rpc("turn/interrupt", { threadId: turn.threadId, turnId: turn.id });
      }));
      await waitForIdle(20000);
    } catch (error) {
      console.warn(`[shutdown] Не удалось штатно завершить turn: ${formatError(error)}`);
    }
  }

  function runLifecycleTransition(task) {
    const run = lifecycleTransitionChain.catch(() => {}).then(task);
    lifecycleTransitionChain = run.catch(() => {});
    return run;
  }

  return {
    checkStopRequest, requestShutdown, runLifecycleTransition, startControlWatcher,
  };
}
