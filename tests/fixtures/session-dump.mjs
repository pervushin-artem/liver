// Памятка и настройки сессии на Node для сверки с лаунчером PowerShell (Test-AgentConfig.ps1).
// Вывод — только ASCII: PowerShell читает stdout в кодировке консоли.
// node session-dump.mjs <id агента Claude>
import { agentGuide, claudeSessionSettings } from "../../console-core/agent-session.mjs";
import { loadConfig } from "../../console-core/config.mjs";

const config = loadConfig();
const agent = config.agents.find((a) => a.id === process.argv[2]);
const project = config.projects.find((p) => p.id === agent.project);
const guide = agentGuide({ engine: "claude", agentId: agent.id, projectId: project.id, projectDir: project.workDir, dataDir: project.dataDir });
const settings = claudeSessionSettings(config, agent.id);
process.stdout.write(JSON.stringify({ guide, settings }).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
