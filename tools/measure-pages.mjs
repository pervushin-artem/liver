// Переход между разделами панели: сколько проходит от щелчка по меню до нарисованного раздела и чего стоит
// серверу каждый запрос разделов. Только отчёт: валит лишь раздел, который не открылся (код 1).
//
//   node tools/measure-pages.mjs [--root <папка app Liver>] [--agents <число>[,<число>…]] [--label <имя>]
//
// Мир замера — временная папка (measure-state.mjs, fillWorld) и снимок службы. Сервер — настоящий, в этом же процессе.
// Страница — в окне Electron без показа на экране (tests/fixtures/desktop-e2e.cjs); разделы открывает щелчок по меню,
// каждый — впервые и ещё раз, при обычном сервере и при сервере, который отвечает на каждый запрос на SLOW_MS позже.
// Нарисован — содержимое раздела заменило прежнее и браузер показал кадр; «Загружаю…» разделом не считается.

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { electronBinary } from "../console-core/platform/desktop.mjs";
import { isMain } from "../console-core/platform/is-main.mjs";
import { longestStall, fillWorld, parseArgs, spread } from "./measure-state.mjs";
import { measureEnv } from "./measure-window.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
/** На столько медленный сервер задерживает каждый ответ. */
export const SLOW_MS = 1000;
/** Переключатель медленного сервера (?ms=): страница замера спрашивает этот путь, настоящей панели он незнаком. */
export const SLOW_PATH = "/measure-slow";
const REPEATS = 5;
/** Что спрашивают разделы. */
const ROUTES = ["/api/state", "/api/status", "/api/terminals", "/api/timers", "/api/timers/today", "/api/agents/a0/timers", "/api/agents/a0/prompt", "/api/layout",
  "/api/disk", "/api/elevation", "/api/window", "/api/voice", "/api/local-models", "/api/deepseek", "/api/diagnostics", "/api/accounts"];
export const SECTIONS = ["/schedule", "/timers", "/projects", "/disk", "/privacy", "/settings", "/agent/a0", "/"];

/**
 * Сценарий страницы: пройти sections → main со строкой JSON [{ section, slow, again, drawnMs, readyMs, loading, shift }].
 * readyMs — пришёл последний ответ, которого раздел ждал; shift — сдвиги содержимого после того, как раздел нарисован.
 */
export const visitScript = (sections, rounds = [[false, false], [false, true], [true, false], [true, true]]) => `(async () => {
  const view = document.getElementById("view");
  const real = window.fetch, seen = [];
  let pending = 0, answeredAt = performance.now(), shift = 0;
  window.fetch = async (url, init) => {
    const counted = !String(url).startsWith("/api/live");
    if (counted) pending += 1;
    try { return await real(url, init); } finally { if (counted) { pending -= 1; answeredAt = performance.now(); } }
  };
  new PerformanceObserver((list) => { for (const entry of list.getEntries()) shift += entry.value; }).observe({ type: "layout-shift" });
  const frame = () => new Promise((done) => requestAnimationFrame(done));
  const pause = (ms) => new Promise((done) => setTimeout(done, ms));
  const quiet = async () => { const end = performance.now() + 60000; while (pending || performance.now() - answeredAt < 300) { if (performance.now() > end) throw new Error("запросы не кончаются"); await pause(20); } };
  for (const [slow, again] of ${JSON.stringify(rounds)}) {
    await real("${SLOW_PATH}?ms=" + (slow ? ${SLOW_MS} : 0));
    if (!again && typeof known === "function") newestAnswers.clear();   // впервые: об ответах разделов страница ещё не знает
    for (const section of ${JSON.stringify(sections)}) {
      await quiet();
      const before = view.firstElementChild;
      const link = document.querySelector('.side a[data-nav="' + section + '"]');
      const startedAt = performance.now();
      if (link) link.click(); else location.hash = "#" + section;
      let loading = false;
      for (;;) {
        await frame();
        const waits = Boolean(view.querySelector(".page-loading"));
        loading ||= waits;
        if (!waits && view.firstElementChild !== before) break;
        if (performance.now() - startedAt > 60000) throw new Error("раздел не открылся: " + section);
      }
      await pause(0);
      const drawnMs = performance.now() - startedAt;
      shift = 0;
      await quiet();
      await frame();
      await pause(0);
      seen.push({ section, slow, again, loading, drawnMs, readyMs: Math.max(drawnMs, answeredAt - startedAt), shift });
    }
  }
  document.querySelector("main").replaceChildren(JSON.stringify(seen));
})()`;

/** Сервер отвечает позже, когда об этом просит страница замера. */
function slowable(server) {
  const [handle] = server.listeners("request");
  let slowMs = 0;
  server.removeListener("request", handle);
  server.on("request", (request, response) => {
    const url = new URL(request.url, "http://panel");
    if (url.pathname === SLOW_PATH) { slowMs = Number(url.searchParams.get("ms")); response.writeHead(204); response.end(); return; }
    if (slowMs && url.pathname.startsWith("/api/") && url.pathname !== "/api/live") setTimeout(() => handle(request, response), slowMs);
    else handle(request, response);
  });
}

/** Открыть панель в окне Electron, выполнить сценарий и вернуть то, что он записал в main. */
async function inWindow({ home, url, script }) {
  const program = electronBinary(join(REPO, "desktop"));
  if (!existsSync(program)) throw new Error("no Electron (npm ci in desktop)");
  const [jobFile, reportFile] = [join(home, "job.json"), join(home, "report.json")];
  writeFileSync(jobFile, JSON.stringify({ url, routes: ["/"], ready: 'typeof routePath !== "undefined" && routePath === "/"', waitMs: 500, afterRoute: script, textMax: 200_000 }));
  await promisify(execFile)(program, [join(REPO, "tests", "fixtures", "desktop-e2e.cjs"), jobFile, reportFile], { windowsHide: true, timeout: 600_000 });
  const [page] = JSON.parse(readFileSync(reportFile, "utf8")).pages;
  if (page.errors.length) throw new Error(page.errors.join("\n"));
  return JSON.parse(page.text);
}

/** Панель мира замера с count агентами: что ответили маршруты (requests: false — не спрашивать) и что записал сценарий окна. */
export async function measurePages(from, count, { script = visitScript(SECTIONS), requests = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), "liver-pages-"));
  let server = null, service = null;
  try {
    const env = measureEnv(home);
    await fillWorld(from, env, count);
    writeFileSync(join(env.AGENT_CONSOLE_HOME, "settings.json"), JSON.stringify({ language: "en", consoles: "liver" }));
    const { loadConfig } = await from("console-core/config.mjs");
    const { configPath } = await from("console-core/paths.mjs");
    const { agents } = loadConfig(configPath(env));
    const startedAt = new Date().toISOString();
    mkdirSync(join(env.AGENT_CONSOLE_HOME, "runtime"), { recursive: true });
    const writeService = () => writeFileSync(join(env.AGENT_CONSOLE_HOME, "runtime", "status.json"), JSON.stringify({ version: 1, supervisor: { pid: process.pid, mode: "headless", startedAt }, writtenAt: new Date().toISOString(),
      agents: agents.map(({ id, engine, purpose }) => ({ key: `${engine}:${id}`, kind: engine, name: purpose, state: "idle", label: "idle", since: startedAt, lastActivity: startedAt })) }));
    writeService();
    service = setInterval(writeService, 5000);
    const { startServer } = await from("web-panel/server.mjs");
    const { launchAuthorization } = await from("web-panel/auth.mjs");
    const secret = "measure-secret";
    const started = await startServer({ env, port: 0, secret, samePeer: async () => true, startSupervisor: async () => {} });
    server = started.server;
    const base = `http://127.0.0.1:${started.port}`;
    const link = async () => (await (await fetch(`${base}/api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(secret).header } })).json()).url;
    const entered = await fetch(await link(), { redirect: "manual" });
    const headers = { Cookie: entered.headers.get("set-cookie").split(";")[0], "X-CSRF-Token": /#k=(.+)$/.exec(entered.headers.get("location"))[1] };
    const routes = [];
    for (const route of requests ? ROUTES : []) {
      const times = [], stalls = [];
      let status = 0;
      for (let i = 0; i <= REPEATS; i += 1) {
        let done = false;
        stalls.push(await longestStall(async () => {
          const at = performance.now();
          const answer = await fetch(base + route, { headers });
          await answer.arrayBuffer();
          status = answer.status;
          times.push(performance.now() - at);
          done = true;
        }, 60_000, () => done));
      }
      routes.push({ route, status, first: times[0], ...spread(times.slice(1)), stall: Math.max(...stalls) });
    }
    slowable(server);
    return { routes, visits: await inWindow({ home, url: await link(), script }) };
  } finally {
    clearInterval(service);
    if (server) { server.closeAllConnections(); await new Promise((done) => server.close(done)); }
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
}

const ms = (value) => `${Math.round(value)} ms`;
/** Строка отчёта о разделе: когда нарисован (в скобках — когда пришли все данные). */
function visitLine(label, section, visits) {
  const one = (slow, again) => {
    const visit = visits.find((v) => v.section === section && v.slow === slow && v.again === again);
    return `${ms(visit.drawnMs)} (${ms(visit.readyMs)}${visit.loading ? ", «loading»" : ""}${visit.shift > 0 ? `, shift ${visit.shift.toFixed(3)}` : ""})`;
  };
  return `page ${label} ${section}: ${one(false, false)}, again ${one(false, true)}; slow server ${one(true, false)}, again ${one(true, true)}`;
}

if (isMain(import.meta.url)) {
  try {
    const { root, agents, label } = parseArgs(process.argv.slice(2));
    for (const count of agents) {
      const { routes, visits } = await measurePages((path) => import(pathToFileURL(join(root, path)).href), count);
      for (const r of routes) console.log(`request ${label}, ${count} agents, ${r.route}: ${r.status}, first ${ms(r.first)}, then ${ms(r.median)} (worst ${ms(r.max)}), thread blocked ${ms(r.stall)}`);
      for (const section of SECTIONS) console.log(visitLine(`${label}, ${count} agents,`, section, visits));
    }
    process.exit();   // сервер замера оставляет свои таймеры
  } catch (error) {
    console.error(`pages measure failed: ${error.stack ?? error.message}`);
    process.exit(1);
  }
}
