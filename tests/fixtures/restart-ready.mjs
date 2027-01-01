// Подставной помощник перезапуска (tests/test-restart.mjs): ставит метку готовности, как
// web-panel/restart.mjs, и выходит. RESTART_FIXTURE_SILENT=1 — молчит (помощник умер сразу);
// RESTART_FIXTURE_LATE=<папка теста> — запоздавший: метки не ставит, пока папка есть;
// RESTART_FIXTURE_WRONG_TOKEN=1 — метка с чужим токеном (запоздавший помощник прежней попытки) и
// ожидание, пока не завершат.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { restartReadyFile } from "../../web-panel/restart-launch.mjs";

const i = process.argv.indexOf("--ready");
const late = process.env.RESTART_FIXTURE_LATE;
if (late) {
  while (existsSync(late)) await new Promise((r) => setTimeout(r, 50));
  process.exit(0);   // тест кончился и убрал папку, а помощника не завершили
}
if (process.env.RESTART_FIXTURE_SILENT !== "1" && i > 0) {
  const file = restartReadyFile(process.env);
  mkdirSync(dirname(file), { recursive: true });
  const wrong = process.env.RESTART_FIXTURE_WRONG_TOKEN === "1";
  writeFileSync(file, JSON.stringify({ token: wrong ? "someone-else" : process.argv[i + 1], pid: process.pid }));
  if (wrong) await new Promise((r) => setTimeout(r, 30_000));
}
