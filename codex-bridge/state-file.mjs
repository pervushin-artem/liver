// Файлы состояния моста Codex (docs/ЭТАЛОН-КОДА.md, п. 8; docs/CODEX.md, «Файлы состояния»):
// state.json (смещение Telegram, общий поток, очередь, группы) и thread.json чата «сессии на
// чат». В них номер потока агента: потерять его — потерять разговор. Поэтому:
// - испорченный файл откладывается рядом (<имя>.corrupt-<время>, readJsonState), строка в
//   журнал моста, начало с чистого;
// - занятый (на Windows его держит антивирус: EBUSY/EPERM/EACCES) не подменяется пустым:
//   при запуске — повтор подольше, не прочитался — исключение, и мост не стартует (супервизор
//   поднимет его снова); пустое состояние поверх живого файла стёрло бы поток при первой записи;
// - не записался — содержимое остаётся в памяти, та же запись повторяется раз в retryMs, пока
//   не ляжет; строка в журнал — одна на серию сбоев и одна на восстановление.

import { readJsonState, retryTransient } from "../console-core/fsutil.mjs";

/** Чтение при запуске: до 8 попыток, паузы в сумме ~7 с — антивирус отпускает файл за секунды. */
export const START_READ = Object.freeze({ attempts: 8, stepMs: 250 });
/** Как часто повторять запись, которая не легла. */
export const RETRY_MS = 10_000;

/** Причина сбоя одним словом для журнала. */
export const why = (error) => error?.code ?? error?.message ?? String(error);

/**
 * Файл состояния при запуске моста. Нет — null. Испорчен — отложен рядом, onCorrupt({ aside,
 * error }), null. Занят — повтор (retry), не прочитался — исключение: стартовать с пустым нельзя.
 */
export function readStateAtStart(path, { onCorrupt = () => {}, retry = START_READ } = {}) {
  return retryTransient(() => readJsonState(path, { onCorrupt }), retry);
}

/**
 * Запись файла, всё содержимое которого — в памяти моста. serialize() — нынешний текст (снимок
 * берётся в момент вызова save), write(text) — записать (синхронно или промисом). Записи идут
 * по одной. Не легла — промис отклоняется (тот, кто зовёт, решает сам: смещение Telegram
 * откатывается и сообщение придёт снова), а через retryMs запись повторяется с нынешним
 * содержимым, пока не ляжет. У отклонения noted = true: в журнале о нём уже сказано.
 * name — что за файл в строке журнала; log(text) — строка в журнал моста.
 */
export function createStateWriter({ name, serialize, write, log = () => {}, retryMs = RETRY_MS }) {
  let failing = false;
  let timer = null;
  let chain = Promise.resolve();
  const says = (text) => { try { log(text); } catch { /* журнал не важнее записи */ } };

  function retryLater() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      save().catch(() => { /* о сбое сказано один раз на серию, повтор назначен заново */ });
    }, retryMs);
    timer.unref?.();
  }

  function save() {
    let text;
    try { text = serialize(); } catch (error) { return Promise.reject(error); }
    const run = chain.catch(() => { /* сбой прошлой записи сказан ей самой */ }).then(() => write(text)).then(() => {
      clearTimeout(timer);
      timer = null;
      if (failing) {
        failing = false;
        says(`${name} снова записывается`);
      }
    }, (error) => {
      if (!failing) says(`${name} не записан (${why(error)}) — содержимое в памяти, повтор раз в ${Math.round(retryMs / 1000)} с`);
      failing = true;
      retryLater();
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { noted: true });
    });
    chain = run;
    return run;
  }

  return {
    save,
    /** Последняя запись не легла: повтор назначен. */
    failing: () => failing,
    /**
     * Конец моста: дождаться идущей записи; последняя не легла — ещё одна попытка сейчас, а не
     * через retryMs (таймер выхода не держит). → true — на диске нынешнее содержимое.
     */
    async flush() {
      await chain.catch(() => { /* сбой сказан самой записью */ });
      if (!failing) return true;
      clearTimeout(timer);
      timer = null;
      try { await save(); return true; } catch {
        says(`${name}: и последняя попытка перед выходом не легла — на диске прежнее содержимое`);
        clearTimeout(timer);
        timer = null;
        return false;
      }
    },
    /** Снять назначенный повтор (тесты). */
    stop() { clearTimeout(timer); timer = null; },
  };
}
