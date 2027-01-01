// Настройка демона сервера моделей: что сменилось после правки и свежий раздел
// deepseek с диска (daemon.mjs — корень демона).
import { createHash } from "node:crypto";
import { statSync } from "node:fs";

import { configFile, readConfig } from "./index.mjs";

// Что в настройке меняет командную строку движка — после reload движок перезапускается.
const ENGINE_FIELDS = ["engine", "fallbackEngine", "model", "modelSha256", "modelsDir", "modelPath", "modelSize", "modelMtimeMs", "template", "contextSize", "parallel", "threads", "device", "sleepIdleSeconds", "cacheRamMiB"];
// Поля уже скачанной модели входят в отпечаток, только когда заданы: у прежних настроек он тот же,
// и запись об откате CUDA после обновления панели не теряется.
const OPTIONAL_KEY_FIELDS = new Set(["modelPath", "modelSize", "modelMtimeMs"]);

/** Отпечаток настройки запуска: сменилась — запись об откате CUDA не про неё. */
export const engineConfigKey = (c) => createHash("sha256").update(JSON.stringify(ENGINE_FIELDS.filter((f) => !OPTIONAL_KEY_FIELDS.has(f) || c?.[f] != null).map((f) => c?.[f] ?? null))).digest("hex").slice(0, 16);

/** Что открыть заново после новой настройки: движок, шлюз перед ним, шлюз DeepSeek. */
export function configChanges(was, next) {
  const changed = (fields) => fields.some((f) => JSON.stringify(next[f]) !== JSON.stringify(was[f]));
  return {
    engine: changed(ENGINE_FIELDS) || (was.enabled === true) !== (next.enabled === true),
    gateway: changed(["parallel", "modelId"]),
    // Модель и адрес — в самом шлюзе; предел расходов и согласия читаются на ходу.
    cloud: next.deepseek?.model !== was.deepseek?.model || next.deepseek?.baseUrl !== was.deepseek?.baseUrl,
  };
}

/** Отметка файла: сменилась — файл переписали; нет файла — "none". */
export function fileVersion(path) {
  try { const st = statSync(path); return `${st.mtimeMs}:${st.size}:${st.ino}`; } catch { return "none"; }
}

/**
 * Раздел deepseek настройки — как он сейчас на диске (перечитывается, когда файл сменился).
 * Согласия, предел дня и «включён» действуют сразу, без reload: панель, снявшая согласие или
 * опустившая предел, не должна ждать, пока до демона дойдёт команда. config.deepseek — то,
 * с чем открыт шлюз (модель, адрес); его меняет только reload.
 */
export function createDeepseekSettings(env) {
  let stamp = null;
  let section = null;
  return () => {
    const now = fileVersion(configFile(env));
    if (now !== stamp || !section) {
      stamp = now;
      try { section = readConfig(env)?.deepseek ?? null; } catch { section = null; }
    }
    return section;
  };
}
