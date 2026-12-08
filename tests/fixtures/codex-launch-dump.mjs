// Окружение моста, собранное на Node, для сверки с agents/codex/launch.ps1 -DryRun
// (Test-CodexAgents.ps1). Вывод — только ASCII: PowerShell читает stdout в кодировке консоли.
// node codex-launch-dump.mjs <id агента Codex>
import { allowedUsers, codexBridgeEnv, prepareCodexLaunch } from "../../console-core/launch-codex.mjs";

const launch = prepareCodexLaunch(process.argv[2]);
const env = codexBridgeEnv(launch, { users: allowedUsers(launch.agentDir), accessStatic: false });
process.stdout.write(JSON.stringify(env).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
