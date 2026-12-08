// Спецификация роутера, собранная на Node, для сверки с agents/claude/launch.ps1 -DryRun
// (Test-AgentConfig.ps1). Вывод — только ASCII: PowerShell читает stdout в кодировке консоли.
// node router-spec-dump.mjs <id агента> <модель>
import { prepareClaudeChats, routerSpec } from "../../console-core/launch-claude-chats.mjs";

const [agentId, model] = process.argv.slice(2);
const spec = routerSpec(prepareClaudeChats(agentId), { model, accessStatic: false });
process.stdout.write(JSON.stringify(spec).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
