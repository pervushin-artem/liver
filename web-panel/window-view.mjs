// Вид страницы (свёрнутые группы, ящик, выбранный чат) при смене окна Liver: прежнее и новое окно хранят его каждое
// у себя. Пока выбрано новое окно, сменить друг друга они могут в любой миг (и новое — упасть), поэтому страница
// отдаёт серверу каждое изменение вида, а другое окно берёт последний один раз, по метке, при открытии
// (public/window-view.js). Лежит в window-view.json каталога панели.

import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { readJsonOrDefault, writeFileAtomic } from "../console-core/fsutil.mjs";
import { consoleHome } from "../console-core/paths.mjs";

/** Ключи вида в localStorage страницы — те же, что VIEW_KEY в public/window-view.js. */
export const VIEW_KEY = /^(?:ac_collapsed|liver\.[\w.:@-]{1,200})$/;
const MAX_KEYS = 1_000;
const MAX_VALUE = 20_000;
const viewFile = (env) => join(consoleHome(env), "window-view.json");

/** Запомнить вид: values — { ключ: строка }; чужое и слишком длинное отбрасывается. → метка или null — нечего. */
export function writeWindowView(env, values) {
  if (!values || typeof values !== "object") return null;
  const own = Object.entries(values).filter(([key, value]) => VIEW_KEY.test(key) && typeof value === "string" && value.length <= MAX_VALUE).slice(0, MAX_KEYS);
  const stamp = randomBytes(9).toString("hex");
  writeFileAtomic(viewFile(env), `${JSON.stringify({ stamp, values: Object.fromEntries(own) })}\n`);
  return stamp;
}

/** { stamp, values } или null: окно ещё не меняли. */
export function readWindowView(env) {
  const view = readJsonOrDefault(viewFile(env));
  return typeof view?.stamp === "string" && view.values && typeof view.values === "object" ? view : null;
}
