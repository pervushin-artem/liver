// Чем кончались открытия своей оболочки окна (shell/, docs/АРХИТЕКТУРА.md, «Передача окна»). Живым окно считается до
// чистого выхода, а не с первого показа: программа окна ставит метку open.json и снимает её, только выходя сама
// (shell/src/mark.rs). Метка осталась, а программы нет — она упала.
//
// Явная неудача (kind "sure") сразу возвращает прежнее окно. Падение после показа ("crash") и молчание ("silent")
// бывают и от чужой беды, поэтому решает второе за сутки; молчание — если подряд: открывшееся окно его прощает.
// Выключение и выход из системы, закрытие самим Liver (closeDesktopApp) и прежний номер программы сбоем не считаются.
//
// runs.json рядом с меткой: strikes — неудачи, untold — о чём человеку ещё не сказали (скажет прежнее окно,
// desktop/main.mjs).

import { rmSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";

import { readJsonOrDefault, writeFileAtomic } from "./fsutil.mjs";
import { shellProfileDir } from "./platform/desktop.mjs";
import { packageParts } from "./runtime-parts.mjs";
import { windowMarkFile } from "./window-mark.mjs";
import { noteWindowFailure } from "./window-shell.mjs";

const SOON_MS = 24 * 3600_000;

/** Подмены — для проверок: bootedAt — когда включён компьютер, note — записать неудачу номера. */
export function createWindowRuns({
  env = process.env, profile = shellProfileDir({ env }), version = packageParts().shell.version, now = Date.now,
  bootedAt = () => Date.now() - uptime() * 1000, note = noteWindowFailure,
} = {}) {
  const mark = windowMarkFile(profile);
  const file = join(profile, "runs.json");
  const read = () => {
    const state = readJsonOrDefault(file);
    return { strikes: Array.isArray(state?.strikes) ? state.strikes : [], untold: state?.untold ?? null };
  };
  const write = (state) => writeFileAtomic(file, `${JSON.stringify(state)}\n`);

  return {
    /** Чем кончилось прошлое окно, если не чистым выходом: { pid, reason, kind } или null. Метка снимается. */
    ended() {
      const last = readJsonOrDefault(mark);
      if (!last) return null;
      rmSync(mark, { force: true });
      const same = last.version === version && last.at >= bootedAt() && (last.session || "") === (env.XDG_SESSION_ID || "");
      if (!same) return null;
      if (last.failure) return { pid: last.pid, reason: last.failure, kind: last.silent ? "silent" : "sure" };
      return { pid: last.pid, reason: "the window program stopped by itself", kind: "crash" };
    },
    /** Записать неудачу. → true — новое окно больше не открывается: до «Проверить снова» или нового номера. */
    count({ reason, kind }) {
      rmSync(mark, { force: true }); // о ней уже известно
      const strikes = read().strikes.filter((strike) => strike.version === version && Math.abs(now() - strike.at) < SOON_MS);
      strikes.push({ at: now(), kind, version });
      const final = kind === "sure" || strikes.length > 1;
      write({ strikes: final ? [] : strikes, untold: { final, reason } });
      if (final) note(reason);
      return final;
    },
    /** Новое окно открылось. */
    opened() {
      const { strikes, untold } = read();
      if (untold || strikes.some(({ kind }) => kind === "silent")) write({ strikes: strikes.filter(({ kind }) => kind !== "silent"), untold: null });
    },
    /** Проверка программы не прошла, и причина уже записана к её номеру (window-shell.mjs): осталось сказать человеку. */
    tell(reason) { write({ ...read(), untold: { final: true, reason } }); },
    /** О чём сказать человеку в прежнем окне: { final, reason } или null. Один раз. */
    takeUntold() {
      const { strikes, untold } = read();
      if (untold) write({ strikes, untold: null });
      return untold;
    },
  };
}
