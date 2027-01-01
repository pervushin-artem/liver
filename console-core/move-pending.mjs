// Незаконченный переезд данных: записи, которые install/move-to-liver.mjs и move-to-projects.mjs
// держат рядом с данными, пока папки перекладываются. Пока переезд не доведён до конца и не
// возвращён, часть папок лежит не там, где их ждёт метка Liver, и панель, поднятая в этот
// момент, работала бы на чужой копии. Поэтому спрашивают все, кто поднимает сервер или службу:
// open.mjs и server.mjs — прямо, ensureSupervisor, служба Linux и macOS и шапка панели — через
// moveHold (panel-stop-mark.mjs), супервизор Windows — Get-UnfinishedMove в
// panel/agent-config.ps1 (те же имена файлов и то же правило).

import { existsSync } from "node:fs";
import { join } from "node:path";

import { readJsonRequired } from "./fsutil.mjs";
import { panelTranslator } from "./i18n.mjs";
import { LIVER_MARKER, consoleHome, defaultConsoleHome, liverDataRoot, liverDataTarget } from "./paths.mjs";

export const liverMoveFile = (env = process.env) => join(liverDataTarget(env), "liver-move.pending.json");
export const projectsMoveFile = (root) => join(root, "projects-move.pending.json");

/**
 * Файл записи о незаконченном переезде или null. Метка уже говорит о новом месте — папки на
 * местах, остались хвосты (убрать запись, дописать пути): это панели не мешает. Данные панели
 * в другом каталоге (AGENT_CONSOLE_HOME) — переезд мест по умолчанию её не касается.
 */
export function unfinishedMove(env = process.env) {
  if (consoleHome(env) !== defaultConsoleHome(env)) return null;
  const liver = liverMoveFile(env);
  if (existsSync(liver) && !existsSync(join(liverDataTarget(env), LIVER_MARKER))) return liver;
  const root = liverDataRoot(env);
  const projects = root && projectsMoveFile(root);
  if (!projects || !existsSync(projects)) return null;
  try {
    const { layout } = readJsonRequired(join(root, LIVER_MARKER));
    if (Number(layout ?? 0) === Number(readJsonRequired(projects).layout)) return null;
  } catch { /* не прочитать — не знаем, где папки: считать незаконченным */ }
  return projects;
}

/** Почему панель не поднята и что делать — на языке панели, одной строкой: её показывает окно Liver. */
export function unfinishedMoveError(env = process.env, reason = unfinishedMove(env)) {
  return new Error(panelTranslator(env)("registry.move.unfinished", { reason }));
}
