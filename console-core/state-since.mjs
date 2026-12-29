// С какого момента агент в нынешнем состоянии и с какого момента он простаивает — когда
// супервизор видит агента впервые: после своего запуска или перезапуска.
//
// Раньше и то и другое отсчитывалось от первого взгляда супервизора. После перезапуска панели
// у всех агентов было «простаивает с ~<время перезапуска>», а полчаса до сна начинались заново:
// агенты, которым не писали сутки, не спали и через час (владелец, 29.12.2026). Теперь начало
// берётся из того, что известно о самом агенте:
//   - простой — последний ход или сообщение (транскрипт, status.json роутера или моста), но не
//     раньше запуска процесса агента: только что разбуженный агент с давним последним
//     сообщением простаивает с подъёма, а не с того сообщения. Не известно одно из двух —
//     начала нет (null): сон считает от первого взгляда, как прежде, страница пишет «с ?»;
//   - «на связи» (служба секретаря) — с запуска процесса;
//   - прочее — время записи о входе в этот класс в истории агента (agent-history.mjs), если
//     последний записанный класс тот же. «Работает» и «простаивает» в истории — один класс
//     running, начало хода по нему не узнать: неизвестно.
// Решение — чистая функция от данных и now. Та же таблица на PowerShell — Get-AgentFirstSightSince
// в panel/agent-status.ps1; равенство держат общие случаи tests/fixtures/state-since-cases.json.

import { stateClass } from "./agent-history.mjs";

/** Время в мс: число, строка ISO или Date. Не время — null. */
function timeOf(value) {
  if (value === null || value === undefined || value === "") return null;
  const ms = typeof value === "number" ? value : value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Начало простоя: последний ход или сообщение, но не раньше запуска процесса агента и не
 * позже now. Неизвестно последнее действие или запуск процесса — null.
 */
export function idleStartOf({ now, lastActivity, processStart }) {
  const last = timeOf(lastActivity);
  const start = timeOf(processStart);
  if (last === null || start === null) return null;
  return Math.min(now, Math.max(last, start));
}

/**
 * С какого момента агент в состоянии state при первом взгляде супервизора: { at, approx }.
 * at — мс или null (неизвестно); approx — время приблизительное (по истории: запись о классе).
 * history — последняя запись класса из истории агента { state, time } или null.
 */
export function firstSightSince({ state, now, lastActivity = null, processStart = null, history = null }) {
  if (state === "idle") return { at: idleStartOf({ now, lastActivity, processStart }), approx: false };
  if (state === "online") {
    const start = timeOf(processStart);
    return { at: start === null ? null : Math.min(now, start), approx: false };
  }
  const cls = stateClass(state);
  const recorded = timeOf(history?.time);
  if (cls && cls !== "running" && history?.state === cls && recorded !== null) return { at: Math.min(now, recorded), approx: true };
  return { at: null, approx: true };
}

/**
 * Запись «с какого времени» после взгляда супервизора: known — прежняя { state, at, approx }
 * или null. Тот же код — прежняя запись. Первый взгляд — firstSightSince; history — функция,
 * журнал читается, только когда он что-то скажет. Смена кода — сейчас, а «простаивает» — с
 * последнего хода, если он не раньше прежнего начала: «запускается» на первом тике после
 * перезапуска иначе сдвигал бы простой на сейчас.
 */
export function nextSince(known, { state, now, lastActivity = null, processStart = null, history = () => null }) {
  if (known && known.state === state) return known;
  if (!known) {
    const cls = stateClass(state);
    return { state, ...firstSightSince({ state, now, lastActivity, processStart, history: cls && cls !== "running" ? history() : null }) };
  }
  const idleAt = state === "idle" ? idleStartOf({ now, lastActivity, processStart }) : null;
  return { state, at: idleAt !== null && (known.at === null || idleAt >= known.at) ? idleAt : now, approx: false };
}
