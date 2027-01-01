// Управление компьютером: резерв для скриптов агента (computer_reserve, computer.mjs — сессия
// управления). Раз в keepMs — напоминание драйверу: плашка и защита владельца не гаснут.
import { MAX_RESERVE_MIN, STOPPED_TEXT } from "./computer-defs.mjs";

const STOP_KEY_PROBLEMS = ["none", "start", "shortcut"];

/** session — общее сессии управления (computer.mjs): held, lease, stop, tr, now, ownerMessageAt. */
export function createReserve({ held, lease, stop, tr, now, ownerMessageAt }, { keepMs }) {
  let timer = null;
  let until = 0;
  let input = "keys";

  function end() {
    if (timer) { clearInterval(timer); timer = null; }
    until = 0;
  }
  async function keepAlive() {
    if (now() >= until) { end(); return; }
    try { await held.call({ op: "keep", input }); } catch (error) { if (error.stopped) await stop.take(); }
  }

  return {
    end,
    /** Инструмент computer_reserve. */
    async start(args) {
      const text = tr();
      const minutes = Number(args.minutes);
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > MAX_RESERVE_MIN) throw new Error(text("computer.lease.reserve_minutes", { max: MAX_RESERVE_MIN }));
      const wanted = args.input === undefined || args.input === null || args.input === "" ? "keys" : String(args.input);
      if (wanted !== "keys" && wanted !== "mouse") throw new Error(text("computer.lease.reserve_input"));
      if (!lease) throw new Error(text("computer.lease.off"));
      if (stop.active) throw Object.assign(new Error(STOPPED_TEXT), { stopped: true });
      const { holder, undo } = lease.reserve(minutes, { task: args.task, ownerAt: ownerMessageAt(), input: wanted });
      try { await held.call({ op: "keep", input: wanted }); } catch (error) {
        if (error.stopped) { await stop.take(); throw error; }
        // Первое напоминание не прошло — резерва нет: аренда как была, ждущие не обмануты.
        try { undo(); } catch { /* каталог недоступен — истечёт сам */ }
        if (!error.noStopKey) throw error;
        const why = STOP_KEY_PROBLEMS.includes(error.noStopKey) ? error.noStopKey : "none";
        throw new Error(text("computer.lease.reserve_no_stop_key", { reason: text(`computer.lease.stop_key_${why}`) }));
      }
      until = Date.parse(holder.reservedUntil);
      input = wanted;
      if (!timer) { timer = setInterval(() => { keepAlive().catch(() => { /* следующее — через keepMs */ }); }, keepMs); timer.unref?.(); }
      return { text: lease.reservedText(new Date(until), minutes) };
    },
  };
}
