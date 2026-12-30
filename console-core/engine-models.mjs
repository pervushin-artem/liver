// Модели движка для выбора — по полю modelSource таблицы движков (console-core/engines.json), а
// не по имени движка: каталог панели (claude-models.json), кэш самого Codex (codex-models.mjs),
// модель сервера моделей этой машины (одна, пока он включён) или каталог облачных моделей
// (deepseek.json). Новый движок с одним из этих источников получает выбор модели сам, в том числе
// в Telegram (/model, console-core/telegram-agent-setting.mjs).

import { CLAUDE_MODELS, claudeModelLabel } from "./claude-models.mjs";
import { codexModels } from "./codex-models.mjs";
import { readDeepseekCatalog } from "./deepseek.mjs";
import { engineOf } from "./engines.mjs";
import { readCatalog } from "./model-install-base.mjs";
import { readConfig as readModelServerConfig } from "./model-server/index.mjs";

/**
 * Модель сервера моделей этой машины: одна, пока он включён. Подпись — из каталога панели, у
 * своей модели из Ollama или LM Studio — её имя оттуда, иначе сам id.
 */
export function installedModelChoices(config, catalog = readCatalog) {
  if (config?.enabled !== true || !config.modelId) return [];
  let name = null;
  try { name = catalog().models.find((m) => m.id === config.modelId)?.name ?? null; } catch { name = null; } // каталог не читается — подпись id
  if (!name && config.modelPath && config.modelName) name = config.modelName;
  return [{ id: config.modelId, label: name ?? config.modelId }];
}

const BY_SOURCE = Object.freeze({
  catalog: () => CLAUDE_MODELS,
  cache: (env) => codexModels(env),
  installed: (env) => {
    let config = null;
    try { config = readModelServerConfig(env); } catch { config = null; } // настройка не читается — модели этой машины нет, как на странице
    return installedModelChoices(config);
  },
  api: () => readDeepseekCatalog().models,
});

/** Модели движка для выбора: [{ id, label }] по порядку показа. Неизвестный движок — исключение. */
export function modelChoices(engine, env = process.env) {
  return BY_SOURCE[engineOf(engine).modelSource](env).map(({ id, label }) => ({ id, label }));
}

/** Подпись модели для людей: из списка движка, у каталога панели — и прошлые модели; иначе сам id. */
export function modelLabelOf(engine, id, choices = modelChoices(engine)) {
  const found = choices.find((m) => m.id === id)?.label;
  if (found) return found;
  return engineOf(engine).modelSource === "catalog" ? claudeModelLabel(id) : String(id ?? "");
}
