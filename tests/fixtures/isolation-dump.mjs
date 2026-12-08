// Расчёт изоляции на Node для сверки с PowerShell (Test-AgentConfig.ps1, Test-CodexAgents.ps1).
// Настоящие пути не добавляются (realPath: () => null): у PowerShell их нет, их проверяет
// tests/test-isolation.mjs. Вывод — только ASCII: PowerShell читает stdout в кодировке консоли.
// node isolation-dump.mjs claude|codex <id агента>
import { loadConfig } from "../../console-core/config.mjs";
import { claudeDenyRules, codexIsolationPlan } from "../../console-core/isolation.mjs";

const [kind, agentId] = process.argv.slice(2);
const options = { realPath: () => null };
const config = loadConfig();
const result = kind === "codex" ? codexIsolationPlan(config, agentId) : claudeDenyRules(config, agentId, options);
process.stdout.write(JSON.stringify(result).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
