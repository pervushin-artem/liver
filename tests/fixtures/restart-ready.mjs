// Подставной помощник перезапуска (tests/test-restart.mjs): ставит метку готовности, как
// web-panel/restart.mjs, и выходит. RESTART_FIXTURE_SILENT=1 — молчит (помощник умер сразу);
// RESTART_FIXTURE_DELAY_MS — ставит метку с опозданием; RESTART_FIXTURE_WRONG_TOKEN=1 — метка
// с чужим токеном (запоздавший помощник прежней попытки) и ожидание, пока не завершат.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { restartReadyFile } from "../../web-panel/restart-launch.mjs";

const i = process.argv.indexOf("--ready");
const delay = Number(process.env.RESTART_FIXTURE_DELAY_MS) || 0;
if (delay) await new Promise((r) => setTimeout(r, delay));
if (process.env.RESTART_FIXTURE_SILENT !== "1" && i > 0) {
  const file = restartReadyFile(process.env);
  mkdirSync(dirname(file), { recursive: true });
  const wrong = process.env.RESTART_FIXTURE_WRONG_TOKEN === "1";
  writeFileSync(file, JSON.stringify({ token: wrong ? "someone-else" : process.argv[i + 1], pid: process.pid }));
  if (wrong) await new Promise((r) => setTimeout(r, 30_000));
}
