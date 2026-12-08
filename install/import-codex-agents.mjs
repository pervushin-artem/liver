// Перенос агентов Codex старой схемы (%USERPROFILE%\.codex\channels\<имя>\agent.json)
// в реестр панели. Повторный запуск ничего не дублирует.
//
//   node install\import-codex-agents.mjs --dry-run      показать план, ничего не писать
//   node install\import-codex-agents.mjs                перенести
//   node install\import-codex-agents.mjs --project main агентов вне проектов — в проект main
//
// Каталоги состояния, токены и agent.json не трогаются (см. console-core/migrate-codex.mjs).
// Работающие агенты не останавливаются: новая версия панели узнаёт их по каталогу.
// Пути для проверок: --home <папка реестра>, --codex-channels <папка>.

import { parseArgs } from "node:util";

import { applyCodexImport, configPath, planCodexImport } from "../console-core/index.mjs";

const { values } = parseArgs({
  options: {
    "dry-run": { type: "boolean", default: false },
    project: { type: "string", default: "" },
    home: { type: "string" },
    "codex-channels": { type: "string" },
  },
});

const env = { ...process.env };
if (values.home) env.AGENT_CONSOLE_HOME = values.home;
if (values["codex-channels"]) env.AGENT_CONSOLE_CODEX_CHANNELS = values["codex-channels"];

try {
  const path = configPath(env);
  const plan = planCodexImport({ env, path, project: values.project });
  console.log(`Реестр: ${path}`);
  console.log(`Агенты Codex старой схемы: ${plan.root}`);
  if (!plan.items.length) console.log("  не найдено ни одного agent.json");
  for (const item of plan.items) {
    const head = item.action === "add" ? `  + ${item.id} → проект ${item.project}` : `  · ${item.id}: пропущен — ${item.reason}`;
    console.log(head);
    for (const note of item.notes) console.log(`      ${note}`);
  }
  if (values["dry-run"]) {
    console.log("\nПробный прогон (--dry-run): ничего не записано.");
  } else {
    const { added, items = [] } = applyCodexImport(plan, { env, path });
    for (const item of items) console.log(`  ${item.id}: доступ — ${item.approval?.reason ?? "?"}`);
    console.log(added ? `\nПеренесено агентов: ${added}. Новая версия панели поднимет их общим лаунчером.` : "\nПереносить нечего.");
  }
} catch (error) {
  console.error(`Ошибка: ${error.message}`);
  process.exit(1);
}
