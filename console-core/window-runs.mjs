// Чем кончались открытия своей оболочки окна (shell/, docs/АРХИТЕКТУРА.md, «Передача окна»). Живым окно считается до
// чистого выхода, а не с первого показа: программа окна ставит метку open.json и снимает её, только выходя сама
// (shell/src/mark.rs). Метка осталась, а программы нет — она упала.
//
// Неудача сразу открывает прежнее окно — на этот раз. Насовсем, до «Проверить снова» или нового номера программы, —
// вторая за сутки: одна бывает и от чужой беды (движок страниц закрыт раньше окна при выходе из системы, Node раз не
// запустился). Виды:
// - unopened — окно не открылось или осталось без страницы: считается, если подряд, открывшееся окно его прощает;
// - crash — упало или зависло после показа: между двумя падениями окно всегда открывалось, поэтому не прощается;
// - lasting — само не пройдёт (программы нет, она другой версии): хватает одного раза.
// Выключение и выход из системы, закрытие самим Liver (closeDesktopApp) и прежний номер программы сбоем не считаются.
//
// runs.json рядом с меткой: strikes — неудачи, untold — причина, о которой человеку ещё не сказали (скажет прежнее
// окно, desktop/main.mjs), previousAt — когда оболочка, оставшаяся без страницы, попросила открыть прежнее.

import { rmSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";

import { readJsonOrDefault, writeFileAtomic } from "./fsutil.mjs";
import { shellProfileDir } from "./platform/desktop.mjs";
import { packageParts } from "./runtime-parts.mjs";
import { windowMarkFile } from "./window-mark.mjs";
import { noteWindowFailure } from "./window-shell.mjs";

const SOON_MS = 24 * 3600_000;
/** Просьба открыть прежнее окно — об открытии, которое идёт сейчас, а не о следующем запуске компьютера. */
const PREVIOUS_MS = 2 * 60_000;

/** Подмены — для проверок: bootedAt — когда включён компьютер, note — записать неудачу номера. */
export function createWindowRuns({
  env = process.env, profile = shellProfileDir({ env }), version = packageParts().shell.version, now = Date.now,
  bootedAt = () => Date.now() - uptime() * 1000, note = noteWindowFailure,
} = {}) {
  const mark = windowMarkFile(profile);
  const file = join(profile, "runs.json");
  const read = () => {
    const state = readJsonOrDefault(file);
    return { strikes: Array.isArray(state?.strikes) ? state.strikes : [], untold: state?.untold ?? null, previousAt: state?.previousAt ?? null };
  };
  const change = (fields) => writeFileAtomic(file, `${JSON.stringify({ ...read(), ...fields })}\n`);

  return {
    /** Чем кончилось прошлое окно, если не чистым выходом: { pid, reason, kind } или null. Метка снимается. */
    ended() {
      const last = readJsonOrDefault(mark);
      if (!last) return null;
      rmSync(mark, { force: true });
      const same = last.version === version && last.at >= bootedAt() && (last.session || "") === (env.XDG_SESSION_ID || "");
      if (!same) return null;
      if (last.failure) return { pid: last.pid, reason: last.failure, kind: "unopened" };
      return { pid: last.pid, reason: "the window program stopped by itself", kind: "crash" };
    },
    /** Записать неудачу. → true — новое окно больше не открывается: до «Проверить снова» или нового номера. */
    count({ reason, kind }) {
      rmSync(mark, { force: true }); // о ней уже известно
      const strikes = read().strikes.filter((strike) => strike.version === version && Math.abs(now() - strike.at) < SOON_MS);
      strikes.push({ at: now(), kind, version });
      const final = kind === "lasting" || strikes.length > 1;
      change({ strikes: final ? [] : strikes, untold: reason });
      if (final) note(reason);
      return final;
    },
    /** Новое окно открылось. */
    opened() {
      const { strikes, untold } = read();
      if (untold || strikes.some(({ kind }) => kind === "unopened")) change({ strikes: strikes.filter(({ kind }) => kind !== "unopened"), untold: null });
    },
    /** Программа не годится, и это уже записано к её номеру (window-shell.mjs): осталось сказать человеку. */
    tell(reason) { change({ untold: reason }); },
    /** О чём сказать человеку в прежнем окне: причина или null. Один раз. */
    takeUntold() {
      const { untold } = read();
      if (untold) change({ untold: null });
      return untold;
    },
    /** Liver сейчас откроется заново — на этот раз прежним окном. */
    askPrevious() { change({ previousAt: now() }); },
    /** Просили ли открыть прежнее. Один раз. */
    takePrevious() {
      const { previousAt } = read();
      if (previousAt === null) return false;
      change({ previousAt: null });
      return Math.abs(now() - previousAt) < PREVIOUS_MS;
    },
  };
}
