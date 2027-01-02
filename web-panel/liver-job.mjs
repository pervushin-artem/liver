// Дело самой панели, начатое из Telegram (console-core/liver-jobs.mjs): отдельный процесс с правами службы,
// которая его запустила. Переживает замену и службы, и сервера — они и меняются. Перезапуск и обновление
// делает сервер панели, как по кнопке страницы: не запущен — сначала поднимается (panel-session.mjs).
//
// Итог — по тому, что стало, а не по тому, что обещано: сервер отвечает новой меткой запуска, и служба
// работает новым процессом. Не поднялись за срок — так и говорится, с последней ошибкой журнала перезапуска.
// Сообщение уходит в личку владельца агента, через чьего бота просили; другого адресата у дела нет.
//
//   node web-panel/liver-job.mjs <дело:номер:движок:агент>

import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

import { maskSecrets, readFleetStatus } from "../console-core/agent-status.mjs";
import { tryFileLock } from "../console-core/file-lock.mjs";
import { messageOf, panelTranslator, readNewWindow, writeNewWindow } from "../console-core/i18n.mjs";
import { claimLiverJob, parseLiverJob, updateLiverJob } from "../console-core/liver-jobs.mjs";
import { linesFromEnd } from "../console-core/log-file.mjs";
import { OwnerMessageError, ownerTarget, sendToOwner } from "../console-core/owner-message.mjs";
import { consoleHome } from "../console-core/paths.mjs";
import { isMain } from "../console-core/platform/is-main.mjs";
import { screenKnown } from "../console-core/platform/window-shell.mjs";
import { reopenLiver } from "../console-core/reopen-window.mjs";
import { serviceText } from "../console-core/service-text.mjs";
import { resolveAgent } from "../console-core/timers.mjs";
import { checkForUpdate, currentVersion, formatVersion } from "../console-core/update.mjs";
import { windowShellStatus } from "../console-core/window-shell.mjs";
import { desktopAppInstalled, desktopWindowOpen, panelBoot } from "./open-panel.mjs";
import { openPanelSession } from "./panel-session.mjs";
import { restartLogName } from "./restart.mjs";

/** Сколько ждать новых сервера и службы после того, как сервер согласился перезапуститься. */
const REPLACE_MS = 4 * 60_000;
/** Установка версии: загрузка на медленной связи — десятки минут. */
const INSTALL_MS = 45 * 60_000;
const STEP_MS = 1000;
/** Нет сети или Telegram просит подождать — пробовать сказать итог столько; потом его скажет сам агент. */
const TELL_MS = 10 * 60_000;
const TELL_STEP_MS = 10_000;
const DETAIL_CHARS = 200;

/** Последняя ошибка журнала перезапуска с момента since — для строки «почему». */
function restartError(env, since) {
  for (const line of linesFromEnd(join(consoleHome(env), restartLogName))) {
    const found = /^(\S+Z) \[\d+\] error: (.*)$/.exec(line.trim());
    if (found && Date.parse(found[1]) >= since) return maskSecrets(found[2]).slice(0, DETAIL_CHARS);
  }
  return "";
}

/** Настоящие шаги; проверки подменяют их по одному. */
const STEPS = {
  session: openPanelSession, boot: panelBoot, fleet: readFleetStatus, update: () => checkForUpdate({ fetch: true }), version: () => formatVersion(currentVersion()),
  windowOpen: () => desktopAppInstalled() && desktopWindowOpen(), windowState: () => windowShellStatus().state, reopen: reopenLiver,
  send: async (agentRef, text, env) => {
    const agent = resolveAgent(agentRef.id, env);
    if (agent?.engine !== agentRef.engine || !agent.stateDir) throw new OwnerMessageError("no agent", "nobody");
    await sendToOwner(ownerTarget(agent, env), text, { env, silent: false });
  },
};

/** Всё дело: взять номер, сделать, записать итог и сказать владельцу. false — номер уже брали. */
export async function runLiverJob(job, { env = process.env, steps = {}, replaceMs = REPLACE_MS, tellMs = TELL_MS, tellStepMs = TELL_STEP_MS, stepMs = STEP_MS } = {}) {
  const d = { ...STEPS, ...steps };
  if (!claimLiverJob(env, job)) return false;
  // Слова — до обновления: оно меняет и словари.
  const t = panelTranslator(env);

  async function check() {
    const update = await Promise.resolve().then(d.update).then((found) => (found.supported ? { available: found.available, latest: found.latest } : { reason: t("liver.job.unsupported") }))
      .catch((error) => ({ reason: messageOf(error, t) }));
    return { update, window: { on: readNewWindow(env), ready: desktopAppInstalled() && d.windowState() === "ready" } };
  }

  /** Просьба к серверу и ожидание замены. ask(request) — что просить; своё «нечего делать» — строкой. */
  async function replace(ask, done) {
    const request = await d.session({ env });
    const before = { boot: await d.boot({ env }), service: d.fleet(env).supervisor?.pid ?? null, at: Date.now() };
    const settled = await ask(request);
    if (settled) return settled;
    let server = false;
    let service = false;
    for (const until = Date.now() + replaceMs; !(server && service) && Date.now() < until;) {
      await pause(stepMs);
      const boot = await d.boot({ env });
      const fleet = d.fleet(env);
      server = Boolean(boot) && boot !== before.boot;
      service = fleet.running && fleet.supervisor.pid !== before.service;
    }
    if (server && service) return done();
    const detail = restartError(env, before.at);
    throw new Error(t(server ? "liver.job.no_service" : "liver.job.no_server", { minutes: Math.round(replaceMs / 60_000) }) + (detail ? ` (${detail})` : ""));
  }

  const restart = () => {
    const window = d.windowOpen();
    return replace((request) => request("POST", "/api/restart", { window }).then(() => ""), () => t("liver.job.restart.done", { version: d.version() }));
  };

  async function update() {
    const from = d.version();
    const window = d.windowOpen();
    let installed = false;
    try {
      return await replace(async (request) => {
        const found = await request("POST", "/api/update/check", {}, { timeoutMs: INSTALL_MS });
        if (found.error) throw new Error(found.error);
        if (!found.supported) throw new Error(t("liver.job.unsupported"));
        if (!found.available) return t("liver.job.update.none", { version: from });
        const result = await request("POST", "/api/update", { target: found.target, window }, { timeoutMs: INSTALL_MS });
        installed = true;
        if (!result.restarting) throw new Error(result.restartError);
        return "";
      }, () => t("liver.job.update.done", { from, to: d.version() }));
    } catch (error) {
      if (!installed) throw error;
      throw new Error(t("liver.job.update.stuck", { version: d.version(), reason: messageOf(error, t) }), { cause: error });
    }
  }

  async function chooseWindow(on) {
    if (on && d.windowState() !== "ready") throw new Error(t("liver.job.window.not_ready"));
    writeNewWindow(env, on);
    const open = d.windowOpen() && screenKnown(process.platform, env);
    if (open) await d.reopen(env);
    return t(open ? "liver.job.window.reopened" : "liver.job.window.saved");
  }

  const work = { restart, update, winnew: () => chooseWindow(true), winold: () => chooseWindow(false) };

  async function tell(text) {
    for (const until = Date.now() + tellMs; ;) {
      try { await d.send(job.agent, serviceText(text, t), env); return true; } catch (error) {
        if (error.kind === "uncertain") return true; // могло дойти: второе сообщение хуже
        const wait = Math.max(tellStepMs, error.retryAfterMs ?? 0);
        if (!["network", "flood"].includes(error.kind) || Date.now() + wait > until) return false;
        await pause(wait);
      }
    }
  }

  if (job.kind === "check") {
    updateLiverJob(env, job.id, { state: "done", ok: true, data: await check() });
    return true;
  }
  let result;
  const release = tryFileLock(join(consoleHome(env), "runtime", "liver-job.lock"), { staleMs: INSTALL_MS + REPLACE_MS });
  try {
    if (!release) throw new Error(t("liver.job.busy"));
    result = { ok: true, text: await work[job.kind]() };
  } catch (error) {
    result = { ok: false, text: t(`liver.job.${job.kind}.failed`, { reason: messageOf(error, t) }) };
  } finally { release?.(); }
  updateLiverJob(env, job.id, { state: "done", ...result });
  if (await tell(result.text)) updateLiverJob(env, job.id, { reported: true });
  return true;
}

if (isMain(import.meta.url)) {
  const job = parseLiverJob(process.argv[2]);
  process.exitCode = job && await runLiverJob(job) ? 0 : 1;
}
