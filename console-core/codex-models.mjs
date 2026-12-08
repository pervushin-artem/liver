// Модели Codex для выбора в веб-панели.
//
// Источник — кэш самого Codex (%CODEX_HOME%\models_cache.json, его пишет Codex
// после входа): список меняется на стороне OpenAI, и зашитый в панель список
// устарел бы с первой новой моделью. Показываются модели с visibility "list" —
// те же, что предлагает выбор модели в самом Codex. Нет кэша (Codex не входил) —
// модель по умолчанию; реестр всё равно принимает любое имя правильной формы.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { CODEX_EFFORTS, DEFAULT_CODEX_MODEL } from "./config.mjs";
import { stripBom } from "./fsutil.mjs";
import { codexHome } from "./paths.mjs";

const FALLBACK = [{ id: DEFAULT_CODEX_MODEL, label: DEFAULT_CODEX_MODEL, efforts: CODEX_EFFORTS }];

export function codexModels(env = process.env) {
  const file = join(codexHome(env), "models_cache.json");
  if (!existsSync(file)) return FALLBACK;
  try {
    const cache = JSON.parse(stripBom(readFileSync(file, "utf8")));
    const models = (Array.isArray(cache?.models) ? cache.models : [])
      .filter((m) => m && typeof m.slug === "string" && m.visibility === "list")
      .map((m) => ({
        id: m.slug,
        label: typeof m.display_name === "string" && m.display_name ? m.display_name : m.slug,
        efforts: (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [])
          .map((level) => level?.effort)
          .filter((effort) => CODEX_EFFORTS.includes(effort)),
      }));
    return models.length ? models : FALLBACK;
  } catch {
    return FALLBACK;
  }
}
