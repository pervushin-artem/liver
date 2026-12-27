#!/usr/bin/env node
// Модель агента из командной строки: node console-core/model-cli.mjs set <агент> <модель>
// Меняет реестр и копию model.txt (setAgentModel). Зовёт консольная панель; код выхода
// не 0 — агента нет в реестре или модель неизвестна. Сообщения — на языке панели.

import { refuseWeakCaller } from "./caller.mjs";
import { messageOf, panelTranslator } from "./i18n.mjs";
import { securePrivateRoots } from "./private-dirs.mjs";
import { setAgentModel } from "./provision.mjs";

const t = panelTranslator(process.env);
const [command, id, model] = process.argv.slice(2);
if (command !== "set" || !id || !model) {
  console.error(t("cli.model.usage"));
  process.exit(2);
}
try {
  refuseWeakCaller("model-cli set"); // реестр — не дело агента на слабой модели (caller.mjs)
  securePrivateRoots();
  const agent = setAgentModel(id, model);
  console.log(`${agent.id}: ${agent.defaultModel}`);
} catch (error) {
  console.error(messageOf(error, t));
  process.exit(1);
}
