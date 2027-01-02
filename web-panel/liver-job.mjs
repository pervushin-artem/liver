// Дело самой панели, начатое из Telegram (console-core/liver-jobs.mjs): отдельный процесс с правами службы,
// которая его запустила. Переживает замену и службы, и сервера — они и меняются. Перезапуск и обновление
// делает сервер панели, как по кнопке страницы: не запущен — сначала поднимается (panel-session.mjs).
//
// Итог — по тому, что стало, а не по тому, что обещано: сервер отвечает новой меткой запуска, и служба
// работает новым процессом. Не поднялись за срок — так и говорится. Причина в чат — простыми словами; чужой
// текст ошибки, стек и пути остаются в restart.log.
// Сообщение уходит в личку владельца агента, через чьего бота просили; другого адресата у дела нет.
//
//   node web-panel/liver-job.mjs <дело:номер:движок:агент>

import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

import { maskSecrets, readFleetStatus } from "../console-core/agent-status.mjs";
import { chatReason } from "../console-core/chat-reason.mjs";
import { tryFileLock } from "../console-core/file-lock.mjs";
import { messageOf, panelTranslator, readNewWindow, writeNewWindow } from "../console-core/i18n.mjs";
import { claimLiverJob, parseLiverJob, updateLiverJob } from "../console-core/liver-jobs.mjs";
import { linesFromEnd } from "../console-core/log-file.mjs";
import { OwnerMessageError, ownerTarget, sendToOwner } from "../console-core/owner-message.mjs";
import { consoleHome } from "../console-core/paths.mjs";
import { isPaused, readPause } from "../console-core/pause-state.mjs";
import { isMain } from "../console-core/platform/is-main.mjs";
import { screenKnown } from "../console-core/platform/window-shell.mjs";
import { reopenLiver } from "../console-core/reopen-window.mjs";
import { serviceText } from "../console-core/service-text.mjs";
import { resolveAgent } from "../console-core/timers.mjs";
import { checkForUpdate, currentVersion, formatVersion } from "../console-core/update.mjs";
import { windowShellStatus } from "../console-core/window-shell.mjs";
import { desktopAppInstalled, desktopWindowOpen, panelBoot } from "./open-panel.mjs";
import { openPanelSession } from "./panel-session.mjs";
import { openRestartLog } from "./restart-log.mjs";
import { restartLogName } from "./restart.mjs";

/** Сколько ждать новых сервера и службы после того, как сервер согласился перезапуститься. */
const REPLACE_MS = 4 * 60_000;
/** Установка версии: загрузка на медленной связи — десятки минут. */
const INSTALL_MS = 45 * 60_000;
const STEP_MS = 1000;
/** Нет сети или Telegram просит подождать — пробовать сказать итог столько; потом его скажет сам агент. */
const TELL_MS = 10 * 60_000;
const TELL_STEP_MS = 10_000;

/** Сбои системы, которые можно назвать простыми словами: код → ключ причины. */
const CAUSES = {
  EADDRINUSE: "liver.job.cause.port", ENOSPC: "liver.job.cause.disk", EACCES: "liver.job.cause.access", EPERM: "liver.job.cause.access",
  ECONNREFUSED: "liver.job.cause.server", ECONNRESET: "liver.job.cause.server", ETIMEDOUT: "liver.job.cause.server",
};
const causeIn = (text) => CAUSES[(String(text).match(/\bE[A-Z]{4,}\b/g) ?? []).find((code) => CAUSES[code])] ?? "";

/** Известная причина в последних ошибках журнала перезапуска с момента since: ключ или "". */
function restartCause(env, since) {
  for (const line of linesFromEnd(join(consoleHome(env), restartLogName))) {
    const found = /^(\S+Z) \[\d+\] error: (.*)$/.exec(line.trim());
    const cause = found && Date.parse(found[1]) >= since && causeIn(found[2]);
    if (cause) return cause;
  }
  return "";
}

/** Отказ словами этого модуля: уходит владельцу как есть. */
class Told extends Error {}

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

  const log = openRestartLog(join(consoleHome(env), restartLogName));
  const details = () => t("liver.job.details", { file: restartLogName });
  const whole = (error) => maskSecrets(error?.stack || error?.message || error);

  /** Ошибка — словами для чата; чужая целиком — в журнал. */
  function reasonOf(error) {
    if (error instanceof Told) return error.message;
    log(`error: liver ${job.kind}`, whole(error));
    const text = messageOf(error, t);
    const cause = CAUSES[error?.code ?? error?.cause?.code] ?? causeIn(text);
    const said = cause ? t(cause) : chatReason(text) || t("liver.job.internal");
    return `${said.replace(/[.\s]+$/, "")}. ${details()}`;
  }

  /** Почему обновить нельзя: не из git или git не читает папку — и что он сказал. */
  function whyUnsupported({ problem }) {
    if (!problem) return t("liver.job.unsupported");
    log(`error: liver ${job.kind}: git`, maskSecrets(problem));
    return `${t("liver.job.git_unreadable", { error: (chatReason(problem) || t("liver.job.internal")).replace(/[.\s]+$/, "") })} ${details()}`;
  }

  /** Что с агентами: на паузе они стоят и дальше, посреди подъёма после неё — лучше молчать. */
  const pausedBefore = readPause(env).state;
  const agentsText = () => {
    const pause = readPause(env);
    if (isPaused(pause)) return ` ${t("liver.job.agents_paused")}`;
    return pause.state === "off" && pausedBefore === "off" ? ` ${t("liver.job.agents_kept")}` : "";
  };

  async function check() {
    const update = await Promise.resolve().then(d.update).then((found) => (found.supported ? { available: found.available, latest: found.latest } : { reason: whyUnsupported(found) }))
      .catch((error) => ({ reason: reasonOf(error) }));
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
    const cause = restartCause(env, before.at);
    const parts = [t(server ? "liver.job.no_service" : "liver.job.no_server", { minutes: Math.round(replaceMs / 60_000) }), ...(cause ? [t("liver.job.cause", { cause: t(cause) })] : []), details()];
    throw new Told(parts.join(" "));
  }

  const restart = () => {
    const window = d.windowOpen();
    return replace((request) => request("POST", "/api/restart", { window }).then(() => ""), () => t("liver.job.restart.done", { version: d.version() }) + agentsText());
  };

  async function update() {
    const from = d.version();
    const window = d.windowOpen();
    let installed = false;
    try {
      return await replace(async (request) => {
        const found = await request("POST", "/api/update/check", {}, { timeoutMs: INSTALL_MS });
        if (found.error) throw new Error(found.error);
        if (!found.supported) throw new Told(whyUnsupported(found));
        if (!found.available) return t("liver.job.update.none", { version: from });
        const result = await request("POST", "/api/update", { target: found.target, window }, { timeoutMs: INSTALL_MS });
        installed = true;
        if (!result.restarting) throw new Error(result.restartError);
        return "";
      }, () => t("liver.job.update.done", { from, to: d.version() }) + agentsText());
    } catch (error) {
      if (!installed) throw error;
      throw new Told(t("liver.job.update.stuck", { version: d.version(), reason: reasonOf(error) }), { cause: error });
    }
  }

  async function chooseWindow(on) {
    if (on && d.windowState() !== "ready") throw new Told(t("liver.job.window.not_ready"));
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
    if (!release) throw new Told(t("liver.job.busy"));
    result = { ok: true, text: await work[job.kind]() };
  } catch (error) {
    result = { ok: false, text: t(`liver.job.${job.kind}.failed`, { reason: reasonOf(error) }) };
  } finally { release?.(); }
  updateLiverJob(env, job.id, { state: "done", ...result });
  if (await tell(result.text)) updateLiverJob(env, job.id, { reported: true });
  return true;
}

if (isMain(import.meta.url)) {
  const job = parseLiverJob(process.argv[2]);
  process.exitCode = job && await runLiverJob(job) ? 0 : 1;
}
