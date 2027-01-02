// Команды панели на сервере без экрана (docs/СЕРВЕР.md). Человек зовёт их программой liver (install/server.sh),
// которая запускает этот файл от имени пользователя панели; служба systemd — serve.mjs. Всё, что меняет панель,
// делает её сервер теми же действиями, что и кнопки страницы (panel-session.mjs).
//
//   node web-panel/cli.mjs setup                          первая настройка: входы, бот, защита, агент (cli-setup.mjs)
//   node web-panel/cli.mjs login                          войти в подписку снова
//   node web-panel/cli.mjs link [--host <имя> --ssh-port <порт>]  команда туннеля SSH и ссылка входа
//   node web-panel/cli.mjs tunnel                         то, что показывает сам туннель: ссылка, Enter — новая
//   node web-panel/cli.mjs status [--wait <секунд>]       код 0 — работают и сервер, и служба
//   node web-panel/cli.mjs restart | stop | update | port

import { once } from "node:events";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { enqueueCommand, readFleetStatus, validateCommand, waitForCommandResult } from "../console-core/agent-status.mjs";
import { messageOf, panelTranslator } from "../console-core/i18n.mjs";
import { stopModelServer } from "../console-core/model-server/index.mjs";
import { activeStopMark, panelPort, writeStopMark } from "../console-core/panel-stop-mark.mjs";
import { isMain } from "../console-core/platform/is-main.mjs";
import { endScripts } from "../console-core/platform/own-scripts.mjs";
import { ensureSupervisor } from "../console-core/supervisor.mjs";
import { stopDaemon } from "../console-core/timers.mjs";
import { currentVersion, formatVersion } from "../console-core/update.mjs";
import { openPanel, panelRunning } from "./open-panel.mjs";
import { openPanelSession } from "./panel-session.mjs";

/** Остановка ждёт агентов: они сохраняют историю (server-lifecycle.mjs). */
const STOP_MS = 190_000;
const EXIT_MS = 15_000;
/** Столько новая служба точно не молчит: команду она берёт первым делом. */
const SERVICE_WAIT_MS = 5_000;
const REPLACE_MS = 4 * 60_000;
const UPDATE_MS = 45 * 60_000;
const STEP_MS = 1_000;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.:_-]*$/;

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "server.mjs");

const option = (args, name) => { const at = args.indexOf(name); return at < 0 ? null : args[at + 1] ?? ""; };
/** Отвечает ли панель. Её настроек ещё нет — нет. */
const running = async (env) => { try { return await panelRunning({ env }); } catch { return false; } };

/** Команда туннеля: наружу порт панели не открыт, и другого пути к странице нет. */
export function tunnelCommand({ port, host, sshPort = 22, user }) {
  return ["ssh", ...(Number(sshPort) === 22 ? [] : ["-p", String(Number(sshPort))]), "-L", `${port}:127.0.0.1:${port}`, `${user}@${host}`].join(" ");
}

/** Панель и команды, которые с ней говорят. out — куда печатать; подмены — для тестов. */
export function createCli({ env = process.env, out = console.log, input = process.stdin, session = openPanelSession, t = panelTranslator(env), replaceMs = REPLACE_MS, stepMs = STEP_MS, serviceWaitMs = SERVICE_WAIT_MS, startService = ensureSupervisor, endServer = () => endScripts([SERVER]), stopModels = stopModelServer } = {}) {
  /** Дальше — только с работающей панелью: поднимает её служба, а не эта команда. */
  async function needPanel() {
    if (!await running(env)) throw new Error(t("host.not_running"));
  }
  const freshLink = () => openPanel({ env, supervise: false, openUrl: () => {} });
  const view = async () => ({ server: await running(env), fleet: readFleetStatus(env) });

  async function until(good, timeoutMs) {
    for (const deadline = Date.now() + timeoutMs; ; await sleep(stepMs)) {
      const now = await view();
      if (good(now)) return now;
      if (Date.now() >= deadline) return null;
    }
  }
  /** Сервер согласился перезапуститься — дождаться новых сервера и службы. */
  async function replaced(before) {
    if (!await until(({ server, fleet }) => server && fleet.running && fleet.supervisor.pid !== before, replaceMs)) throw new Error(t("host.not_replaced"));
  }

  /** Ответили — ещё не вышли, а «остановлено» говорится, когда нет ни сервера, ни службы. */
  const gone = () => until(({ server, fleet }) => !server && !fleet.running, EXIT_MS);

  /**
   * Сервера нет, он завис или его остановили раньше, а агенты могут работать и без службы. Останавливать их умеет
   * только служба: команда ставится до её запуска, поэтому никого поднять она не успевает.
   */
  async function stopWithoutServer() {
    const port = panelPort(env);
    if (!port) { out(t("host.stopped")); return 0; } // панель ещё ни разу не запускалась
    if (activeStopMark(port)?.reason === "move") throw new Error(t("open.move_running"));
    writeStopMark(port, "stop"); // первой: сторож обновления и служба systemd не поднимут панель обратно
    await endServer();
    const id = enqueueCommand(env, validateCommand({ action: "quit", value: "agents" }));
    let result = null;
    // Прежняя служба могла как раз выходить и команду уже не взять: тогда — ещё раз, уже новой.
    for (const deadline = Date.now() + STOP_MS; !result && Date.now() < deadline;) {
      await startService({ env });
      result = await waitForCommandResult(env, id, { timeoutMs: serviceWaitMs });
    }
    await gone();
    stopDaemon(env);
    try { await stopModels(env); } catch (error) { out(messageOf(error, t)); }
    if (!result?.ok && result?.message) out(result.message);
    out(t(result?.ok ? "host.stopped" : "host.stopped_partly"));
    return result?.ok ? 0 : 1;
  }

  async function askPerson(options) {
    await needPanel();
    const { runSetup } = await import("./cli-setup.mjs");
    await runSetup({ env, request: await session({ env }), out, ...options });
  }

  return {
    async link(args) {
      await needPanel();
      const host = option(args, "--host") || t("host.link.address");
      if (option(args, "--host") && !HOST_RE.test(host)) throw new Error(t("host.link.bad_host"));
      const command = tunnelCommand({ port: panelPort(env), host, sshPort: option(args, "--ssh-port") || 22, user: env.USER || "liver" });
      out(`${t("host.link.tunnel")}\n\n  ${command}\n\n${t("host.link.open")}\n\n  ${await freshLink()}\n\n${t("host.link.note")}`);
    },
    async tunnel() {
      // Каждый раз: панель могли остановить, пока туннель открыт, и ссылка не должна её поднимать.
      const show = async () => { await needPanel(); out(`\n${t("host.link.open")}\n\n  ${await freshLink()}\n\n${t("host.tunnel.keep")}`); };
      await show();
      const lines = createInterface({ input });
      const over = once(lines, "close");
      lines.on("line", () => { show().catch((error) => out(messageOf(error, t))); });
      await over; // туннель закрыли
    },
    async status(args) {
      const seconds = Number(option(args, "--wait") ?? 0);
      const good = ({ server, fleet }) => server && fleet.running;
      const now = await until(good, (Number.isFinite(seconds) ? seconds : 0) * 1000) ?? await view();
      out(t("host.status.version", { version: formatVersion(currentVersion()) }));
      out(t(now.server ? "host.status.server_on" : "host.status.server_off", { port: panelPort(env) ?? "—" }));
      out(t(now.fleet.running ? "host.status.service_on" : "host.status.service_off", { count: now.fleet.agents.length }));
      return good(now) ? 0 : 1;
    },
    async restart() {
      await needPanel();
      const before = readFleetStatus(env).supervisor?.pid ?? null;
      await (await session({ env }))("POST", "/api/restart", { window: false });
      await replaced(before);
      out(t("host.restarted"));
    },
    async stop() {
      if (!await running(env)) return stopWithoutServer();
      const serviceRuns = readFleetStatus(env).running;
      let answer;
      try { answer = await (await session({ env }))("POST", "/api/shutdown", { agents: true }, { timeoutMs: STOP_MS }); } catch (error) {
        // Сервер выходил как раз в этот миг: его остановил кто-то другой.
        if (await running(env)) throw error;
        return stopWithoutServer();
      }
      await gone();
      if (!answer.agentsStopped && !serviceRuns) return stopWithoutServer(); // остановить агентов было некому
      for (const { ok, message } of answer.steps) if (!ok && message) out(message);
      out(t(answer.agentsStopped ? "host.stopped" : "host.stopped_partly"));
      return answer.agentsStopped ? 0 : 1;
    },
    async update() {
      await needPanel();
      const before = readFleetStatus(env).supervisor?.pid ?? null;
      const request = await session({ env });
      const found = await request("POST", "/api/update/check", {}, { timeoutMs: UPDATE_MS });
      if (found.error) throw new Error(found.error);
      if (!found.available) { out(t("host.update.none", { version: formatVersion(found.current) })); return; }
      out(t("host.update.installing", { version: formatVersion(found.latest) }));
      const result = await request("POST", "/api/update", { target: found.target, window: false }, { timeoutMs: UPDATE_MS });
      if (!result.restarting) throw new Error(result.restartError);
      await replaced(before);
      out(t("host.update.done", { version: formatVersion(found.latest) }));
    },
    port() { out(String(panelPort(env) ?? "")); },
    setup: () => askPerson({}),
    login: () => askPerson({ loginOnly: true }),
  };
}

if (isMain(import.meta.url)) {
  const t = panelTranslator();
  const [name, ...args] = process.argv.slice(2);
  const commands = createCli({ t });
  if (!Object.hasOwn(commands, name ?? "")) {
    console.error(t("host.usage"));
    process.exitCode = 2;
  } else {
    try { process.exitCode = await commands[name](args) ?? 0; } catch (error) { console.error(messageOf(error, t)); process.exitCode = 1; }
  }
}
