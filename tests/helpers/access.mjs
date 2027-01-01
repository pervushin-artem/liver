// Прочитать список доступа — изменить — записать, с проверкой движка: подготовка и правила списков в
// тестах. В продукте списки меняет только guard.mjs — со вторым фактором и одобренной копией.

import { checkAccessForEngine, readAccess, writeAccess } from "../../console-core/access.mjs";

export function updateAccess(stateDir, transform, { engine = "claude" } = {}) {
  const next = transform(readAccess(stateDir, { engine }));
  checkAccessForEngine(engine, next);
  writeAccess(stateDir, next);
  return next;
}
