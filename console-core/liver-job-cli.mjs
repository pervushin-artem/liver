// Начать дело панели (liver-jobs.mjs) — для супервизора Windows (panel/supervisor-actions.ps1); служба Linux и
// macOS зовёт startLiverJob сама.
//   node console-core/liver-job-cli.mjs <значение действия liver> --json-out <файл>   → { ok, message }
import { validateCommand } from "./agent-status.mjs";
import { writeFileAtomic } from "./fsutil.mjs";
import { messageOf, panelTranslator } from "./i18n.mjs";
import { startLiverJob } from "./liver-jobs.mjs";

const [value, , out] = process.argv.slice(2);
const t = panelTranslator();
let answer = { ok: true, message: t("liver.job.started") };
try { await startLiverJob(process.env, validateCommand({ action: "liver", value }).value); } catch (error) { answer = { ok: false, message: messageOf(error, t) }; }
writeFileAtomic(out, JSON.stringify(answer));
