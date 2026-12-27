// Подставной помощник перезапуска (tests/test-restart.mjs): ставит метку готовности, как
// web-panel/restart.mjs, и выходит. RESTART_FIXTURE_SILENT=1 — молчит (помощник умер сразу).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { restartReadyFile } from "../../web-panel/restart-launch.mjs";

const i = process.argv.indexOf("--ready");
if (process.env.RESTART_FIXTURE_SILENT !== "1" && i > 0) {
  const file = restartReadyFile(process.env);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ token: process.argv[i + 1], pid: process.pid }));
}
