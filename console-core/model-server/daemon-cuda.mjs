// Откат движка CUDA → Vulkan у демона моделей (docs/АРХИТЕКТУРА.md, «Установка локальной модели»): когда
// откатиться, что записать для следующего запуска и сколько ждать загрузку. Движок поднимает
// engine.mjs, он и сообщает сюда о сбоях.
import { rmSync } from "node:fs";

import { readJsonOrDefault, writeFileAtomic } from "../fsutil.mjs";
import { engineConfigKey } from "./daemon-settings.mjs";
import { cudaFallbackFile } from "./index.mjs";

// Какие сбои — от самой CUDA. Нет здесь port_busy, model_* и bad_arguments: с Vulkan было бы то
// же, а откат спрятал бы настоящую причину.
const CUDA_FALLBACK_KINDS = Object.freeze([
  "engine_exited", "engine_spawn_failed", "load_timeout", "unhealthy", "cuda_failed", "cuda_device_missing", "out_of_memory",
  "engine_missing", "engine_marker", "engine_file_missing", "engine_sha_mismatch",
]);
// Зависла при загрузке — в следующий раз ждать её недолго. Нехватка видеопамяти бывает временной
// (её заняла игра) — следующий запуск демона пробует CUDA как обычно.
const CUDA_HANG_KINDS = Object.freeze(["load_timeout", "unhealthy"]);
const CUDA_RETRY_LOAD_TIMEOUT_MS = 2 * 60_000;
const CUDA_CRASH_LIMIT = 3;
const CUDA_CRASH_WINDOW_MS = 10 * 60_000;
const CUDA_FALLBACK_KEEP_MS = 7 * 24 * 3600_000; // старше — не верим: драйвер могли обновить

/** Запись прошлого отката — про эту настройку и недавняя. */
export const noteFits = (note, config, now = Date.now()) =>
  note.config === engineConfigKey(config) && now - Date.parse(note.at) < CUDA_FALLBACK_KEEP_MS;

/** Падения за последнее окно вместе с нынешним. */
export const recentCrashes = (crashes, now, windowMs) => [...crashes.filter((t) => now - t < windowMs), now];

/** daemon — объект демона (daemon.mjs): env, log и нынешняя настройка config. */
export function createCudaFallback(daemon, { retryLoadTimeoutMs = CUDA_RETRY_LOAD_TIMEOUT_MS, crashLimit = CUDA_CRASH_LIMIT, crashWindowMs = CUDA_CRASH_WINDOW_MS } = {}) {
  const { env, log } = daemon;
  const file = cudaFallbackFile(env);
  let fallback = null; // откат этого демона: { from, kind, at } или null
  let trying = null; // папка движка, с которой идёт текущий запуск
  let crashes = []; // когда CUDA падала после «готов» (мс)
  const forgetNote = () => { try { rmSync(file, { force: true }); } catch { /* нет — и хорошо */ } };

  // Прошлый откат: та же настройка, недавно и CUDA зависла — срок загрузки короче.
  function hungLastTime() {
    const note = readJsonOrDefault(file, null);
    if (!note || typeof note !== "object") return false;
    if (!noteFits(note, daemon.config)) { rmSync(file, { force: true }); return false; }
    return CUDA_HANG_KINDS.includes(note.kind);
  }
  let hungBefore = hungLastTime();

  const onCuda = () => {
    const { engine, fallbackEngine } = daemon.config;
    return !fallback && Boolean(fallbackEngine) && trying === engine && fallbackEngine !== engine;
  };
  function fallBack(kind, extra = {}) {
    const { config } = daemon;
    fallback = { from: "cuda", kind, at: new Date().toISOString(), ...extra };
    crashes = [];
    log({ event: "cuda_fallback", kind, ...extra });
    try { writeFileAtomic(file, JSON.stringify({ engine: config.engine, fallbackEngine: config.fallbackEngine, kind, at: fallback.at, config: engineConfigKey(config), ...extra })); }
    catch (error) { log({ event: "write_failed", file: "cuda_fallback", code: error?.code ?? "" }); }
    return true;
  }

  return {
    get state() { return fallback ? { ...fallback } : null; },
    /** Папка движка для нового запуска. */
    pickEngine() {
      const { engine, fallbackEngine } = daemon.config;
      trying = fallback && fallbackEngine ? fallbackEngine : engine;
      return trying;
    },
    /** CUDA этой настройки уже зависала при загрузке — ждать её недолго, потом Vulkan. */
    loadTimeoutMs: (backend) => (backend === "cuda" && hungBefore && daemon.config.fallbackEngine ? retryLoadTimeoutMs : undefined),
    /** Движок дошёл до «готов». CUDA — прошлый откат больше не про эту машину. */
    onReady(backend) {
      if (fallback || backend !== "cuda") return;
      hungBefore = false;
      forgetNote();
    },
    /** Движок не дошёл до «готов»: с CUDA и запасным Vulkan — откат, если причина в CUDA (один раз до новой настройки). */
    onStartFailed(kind) {
      return onCuda() && CUDA_FALLBACK_KINDS.includes(kind) && fallBack(kind);
    },
    /** CUDA упала после «готов»: crashLimit раз за crashWindowMs — откат, иначе обычная выдержка. */
    onCrashed(kind) {
      if (!onCuda()) return false;
      crashes = recentCrashes(crashes, Date.now(), crashWindowMs);
      log({ event: "cuda_crash", kind, count: crashes.length });
      return crashes.length >= crashLimit && fallBack(kind, { crashes: crashes.length });
    },
    /** Новая настройка — CUDA пробуется снова, со всем сроком загрузки. */
    reset() {
      fallback = null;
      crashes = [];
      hungBefore = false;
      forgetNote();
    },
  };
}
