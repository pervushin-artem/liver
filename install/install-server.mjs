// Установка панели на сервер без экрана — от имени её пользователя. Зовёт install/server.sh, когда система, этот
// пользователь, программа (<Liver>/app) и Node уже на местах. Код панели тот же, что на компьютере; здесь — то,
// чем сервер отличается: признак headless в settings.json, bun вместо установочного файла с частями, окно не
// ставится, службу systemd держит web-panel/serve.mjs. Повторный запуск доделывает недостающее и работающую
// панель не трогает.

import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { prepareClaude } from "../console-core/claude-setup.mjs";
import { panelTranslator, readHeadless, writeHeadless } from "../console-core/i18n.mjs";
import { UNIT, autostartFile, autostartNeedsLinger, enableAutostart } from "../console-core/platform/autostart.mjs";
import { RUNTIME_DIR, bundledPath } from "../console-core/platform/bundled.mjs";
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке
import { isMain } from "../console-core/platform/is-main.mjs";
import { fetchPart, packageParts, partFiles, unpack } from "../console-core/runtime-parts.mjs";
import { knownPlace, placeLiver } from "./install.mjs";
import { checkMachine } from "./setup.mjs";

/** PATH службы: одинаковый при каждом запуске установки; папки самой панели она добавляет себе при старте. */
const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

const APP = join(dirname(fileURLToPath(import.meta.url)), "..");
const output = (program, args) => { try { return execFileSync(program, args, { windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; } };

/** bun той версии, что в таблице частей: в runtime/bin, как у установочного файла. */
async function ensureBun(t) {
  const { bun } = packageParts();
  const target = join(RUNTIME_DIR, "bin", "bun");
  if (output(target, ["--version"]) === bun.version) return;
  const [[url, sha256]] = partFiles(bun);
  console.log(t("install.server.parts"));
  const work = join(RUNTIME_DIR, ".parts-bun");
  rmSync(work, { recursive: true, force: true });
  try {
    const archive = join(work, basename(new URL(url).pathname));
    mkdirSync(work, { recursive: true });
    await fetchPart(url, archive, sha256);
    await unpack(archive, join(work, "unpacked"));
    mkdirSync(dirname(target), { recursive: true });
    rmSync(target, { force: true }); // работающий bun держит прежний файл, а не имя
    cpSync(join(work, "unpacked", basename(archive, ".zip"), "bun"), target);
    chmodSync(target, 0o755);
  } catch (error) { throw new Error(t("install.server.parts_failed", { reason: error.message }), { cause: error }); } finally { rmSync(work, { recursive: true, force: true }); }
}

/** Включить службу и запустить её. Файл тот же и служба работает — не трогать: перезапуск остановил бы агентов. */
async function startService(t) {
  const file = autostartFile();
  const before = existsSync(file) ? readFileSync(file, "utf8") : null;
  await enableAutostart({ env: { ...process.env, PATH: SYSTEM_PATH } });
  console.log(t("install.server.on", { file }));
  const active = output("systemctl", ["--user", "is-active", UNIT]) === "active";
  if (active && before === readFileSync(file, "utf8")) return;
  execFileSync("systemctl", ["--user", active ? "restart" : "start", UNIT], { windowsHide: true, stdio: "inherit" });
}

async function main() {
  let t = panelTranslator();
  if (!autostartNeedsLinger()) throw new Error(t("install.server.linux_only"));
  if (process.getuid() === 0) throw new Error(t("install.setup.root"));
  const known = knownPlace({ repo: APP });
  if (known?.base) placeLiver({ base: known.base, repo: APP, t });
  if (!readHeadless()) writeHeadless(process.env, true);
  t = panelTranslator();
  await ensureBun(t);
  process.env.PATH = bundledPath(process.env.PATH); // папки runtime/bin при запуске могло ещё не быть
  const results = await checkMachine({ install: true, t });
  for (const { level, text } of results) console.log(`  ${t(`install.setup.mark.${level}`).padEnd(7)} ${text}`);
  if (results.some(({ level }) => level === "error")) throw new Error(t("install.setup.fix_errors"));
  // Claude Code и плагин Telegram — часть установки. Без сети или места поставит панель при запуске.
  if (!prepareClaude({ t })) console.log(t("install.server.claude_later"));
  await startService(t);
}

if (isMain(import.meta.url)) {
  try { await main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
