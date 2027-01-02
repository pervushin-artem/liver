// Стоит ли «Пауза агентов»: чтение файла паузы — и ничего больше. Отдельно от решений (agent-pause.mjs), чтобы
// долгий процесс, которому нужен один ответ «пауза ли», не держал их в своём коде (code-stamp.mjs: иначе правка
// решений перезагружала бы модель). Что в файле — в agent-pause.mjs.

import { join } from "node:path";

import { readJsonState } from "./fsutil.mjs";
import { consoleHome } from "./paths.mjs";

export const PAUSE_VERSION = 1;

export const pauseFile = (env = process.env) => join(consoleHome(env), "runtime", "pause.json");

/** Состояние паузы; нет файла — выключена. Испорченный откладывается рядом (readJsonState) — пауза снята. */
export function readPause(env = process.env, { onCorrupt } = {}) {
  const saved = readJsonState(pauseFile(env), { onCorrupt });
  return saved && ["paused", "resuming", "off"].includes(saved.state) ? saved : { version: PAUSE_VERSION, state: "off", spans: Array.isArray(saved?.spans) ? saved.spans : [] };
}

export const isPaused = (state) => state?.state === "paused";
