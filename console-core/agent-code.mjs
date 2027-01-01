// Устаревший агент: его процесс поднят до того, как сменился код, с которым работают агенты
// (просьба владельца 19.12.2026: «обновления должны доходить до всех агентов сами»).
//
// Новые возможности агент получает только при запуске: правку плагина Telegram, памятку,
// правила сессии, мост Codex. Работающий сутками агент обновления не видел. Поэтому
// супервизоры (panel/launch-all.ps1 на Windows, console-core/service на Linux и macOS)
// усыпляют устаревшего агента после короткого простоя (OUTDATED_IDLE_MINUTES), а не
// получасового: сон — это мягкая остановка, и на следующее сообщение агент поднимается уже
// с новым кодом, со своим разговором.
//
// Отпечаток — по содержимому файлов, которые исполняет или читает агент. Момент смены
// отпечатка хранится в каталоге панели: перезапуск службы не делает всех агентов
// «устаревшими» заново, а первый запуск этой проверки — делает (их код и правда неизвестен).

import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

import { runtimeDir } from "./agent-status.mjs";
import { CODE_ROOT, stampOf } from "./code-stamp.mjs";
import { readJsonOrDefault, writeFileAtomic } from "./fsutil.mjs";

import { isMain } from "./platform/is-main.mjs";
import { SUPERVISOR_POLICY } from "./supervisor-policy.mjs";
/** Что исполняет или читает агент: лаунчеры, плагин и его правки, роутер, мост, памятка, тексты. */
export const AGENT_CODE_DIRS = ["agents", "claude-router", "codex-bridge", "console-core", "console-host", "panel", "locales"];
const CODE_FILE = /\.(mjs|js|cjs|json|ps1|psm1|md|ts)$/;
export const OUTDATED_IDLE_MINUTES = SUPERVISOR_POLICY.sleep.outdatedIdleMinutes; // supervisor-policy.json

function filesIn(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.name !== "node_modules" && !entry.name.startsWith("."))
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const path = join(dir, entry.name);
      return entry.isDirectory() ? filesIn(path) : CODE_FILE.test(entry.name) ? [path] : [];
    });
}

/** Отпечаток кода агентов. Путь — относительно корня: перенос папки панели кода не меняет. */
export function agentCodeStamp(root = CODE_ROOT) {
  return stampOf(root, AGENT_CODE_DIRS.flatMap((dir) => filesIn(join(root, dir))).map((path) => relative(root, path).replaceAll("\\", "/")));
}

export function agentCodeFile(env = process.env) { return join(runtimeDir(env), "agent-code.json"); }

const savedMark = (env) => readJsonOrDefault(agentCodeFile(env), null); // нет — заведёт currentMark

/** Отметка о коде на диске: { stamp, changedAt }. Отпечаток другой или его нет — записывается новая, «сейчас». */
function currentMark({ env = process.env, now = new Date(), root = CODE_ROOT } = {}) {
  const stamp = agentCodeStamp(root);
  const saved = savedMark(env);
  if (saved?.stamp === stamp && Number.isFinite(Date.parse(saved.changedAt))) return saved;
  const mark = { stamp, changedAt: now.toISOString() };
  writeFileAtomic(agentCodeFile(env), JSON.stringify(mark));
  return mark;
}

/** Когда сменился код агентов (ISO). Агент, поднятый раньше этого момента, — устаревший. */
export const codeChangedAt = (options) => currentMark(options).changedAt;

/** Отпечаток кода на диске; отметка обновлена. Долгий процесс панели называет им код, с которым поднят. */
export const currentCodeStamp = (options) => currentMark(options).stamp;

/** Отпечаток из отметки, без обхода файлов (её обновляют службы раз в минуту); отметки нет — null. */
export const knownCodeStamp = (env = process.env) => savedMark(env)?.stamp ?? null;

/** Устарел ли процесс, поднятый в startedMs (мс эпохи). Неизвестное время — нет: не будим зря. */
export function isOutdated(startedMs, changedAtIso) {
  const changed = Date.parse(changedAtIso ?? "");
  return Number.isFinite(startedMs) && Number.isFinite(changed) && startedMs < changed;
}

// CLI для супервизора Windows: node console-core/agent-code.mjs changed-at → ISO-время.
if (isMain(import.meta.url)) {
  if (process.argv[2] !== "changed-at") { process.stderr.write("использование: agent-code.mjs changed-at\n"); process.exit(2); }
  process.stdout.write(`${codeChangedAt()}\n`);
}
