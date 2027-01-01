// Предзагрузка моста Codex (tests/test-codex-stop.mjs): просьба остановиться приходит, когда процесс уже
// запущен, а сам мост ещё не начался. STOP_FIXTURE_MODE — её режим, STOP_FIXTURE_BUSY — сколько первых
// попыток забрать файл откажут (на Windows его держит антивирус).
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const file = join(process.env.CODEX_TELEGRAM_STATE_DIR, "stop.request");
fs.writeFileSync(file, `${process.env.STOP_FIXTURE_MODE} ${new Date().toISOString()}`);

let busy = Number(process.env.STOP_FIXTURE_BUSY ?? 0);
const { renameSync } = fs;
fs.renameSync = (from, to) => {
  if (from === file && busy-- > 0) throw Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" });
  return renameSync(from, to);
};
syncBuiltinESMExports();
