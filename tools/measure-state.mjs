// Цена снимка панели (GET /api/state: его берёт каждое открытое окно раз в 30 с) и сверки «на диске
// другая версия?» (web-panel/build-stamp.mjs, раз в минуту) — шаг checks.yml «Measure panel state».
// Только отчёт: числа сборку не валят, валит лишь неверный ответ сервера (код 1).
//
//   node tools/measure-state.mjs [--root <папка app Liver>] [--agents <число>[,<число>…]] [--label <имя>]
//
// Мир замера — временная папка: 2FA включена, у каждого агента одобренный список доступа и один
// таймер, агенты — Claude и Codex через одного, по десять на проект. Сервер — настоящий, в этом же
// процессе. Снимок сервер собирает одним куском, не отпуская поток: время ответа — это и время, на
// которое он занят. У сверки кода своё число: самая долгая остановка потока за время сверки.
// Чтения файлов считает подмена функций node:fs, обращения stat и readdir — отдельным числом.

import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isMain } from "../console-core/platform/is-main.mjs";
import { measureEnv } from "./measure-window.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const REQUESTS = 20;
const AGENTS_PER_PROJECT = 10;
/** Сколько наблюдать за потоком после вызова сверки кода: с запасом на медленный диск машины CI. */
const CODE_CHECK_MS = 3000;

/** Параметры командной строки → { root, agents: [число…], label }. */
export function parseArgs(argv) {
  const out = { root: REPO, agents: [20, 60], label: `${process.platform}-${process.arch}` };
  for (let i = 0; i < argv.length; i += 2) {
    const [name, value] = [argv[i], argv[i + 1]];
    if (value === undefined) throw new Error(`${name}: no value`);
    if (name === "--root") out.root = resolve(value);
    else if (name === "--agents") out.agents = value.split(",").map(Number);
    else if (name === "--label") out.label = value;
    else throw new Error(`unknown option ${name}`);
  }
  if (!out.agents.every((n) => Number.isInteger(n) && n > 0)) throw new Error("--agents: whole numbers > 0");
  return out;
}

// --- счёт обращений к диску -------------------------------------------------------
const counted = { reads: 0, looks: 0 };
function countFs() {
  const wrap = (target, name, key) => {
    const real = target[name];
    target[name] = function counting(...args) { counted[key]++; return real.apply(this, args); };
  };
  for (const target of [fs, fs.promises]) {
    wrap(target, target === fs ? "readFileSync" : "readFile", "reads");
    for (const name of target === fs ? ["statSync", "existsSync", "readdirSync"] : ["stat", "readdir"]) wrap(target, name, "looks");
  }
  syncBuiltinESMExports();
}
const since = (start) => ({ reads: counted.reads - start.reads, looks: counted.looks - start.looks });

/** Самая долгая остановка потока за ms после вызова fn (сам вызов — тоже в счёт); done() — кончить раньше. */
export async function longestStall(fn, ms, done = () => false) {
  let last = performance.now();
  const until = last + ms;
  let worst = 0;
  fn();
  while (last < until && !done()) {
    await new Promise((next) => setImmediate(next));
    const now = performance.now();
    worst = Math.max(worst, now - last);
    last = now;
  }
  return worst;
}

export const spread = (values) => { const sorted = [...values].sort((a, b) => a - b); return { median: sorted[Math.floor(sorted.length / 2)], max: sorted.at(-1) }; };

/** Агенты, одобренные списки и таймеры мира замера — теми же функциями, что у панели. */
export async function fillWorld(from, env, count) {
  const { beginEnrollment, confirmEnrollment, readProjection, writeApproval } = await from("console-core/guard.mjs");
  const { base32Decode, totp } = await from("console-core/totp.mjs");
  const { updateRegistry } = await from("console-core/config.mjs");
  const { configPath, stateDirOf } = await from("console-core/paths.mjs");
  const { guardKindOf } = await from("console-core/engines.mjs");
  const { saveTimers } = await from("console-core/timers.mjs");
  const now = Date.now();
  confirmEnrollment(env, totp(base32Decode(beginEnrollment(env, { ownerUserId: "42", now }).secret), now / 1000), now);
  const projects = Array.from({ length: Math.ceil(count / AGENTS_PER_PROJECT) }, (_, i) => ({ id: `p${i}`, name: `Project ${i}`, workDir: join(env.USERPROFILE, `p${i}`) }));
  const agents = Array.from({ length: count }, (_, i) => ({ id: `a${i}`, engine: i % 2 ? "codex" : "claude", project: `p${Math.floor(i / AGENTS_PER_PROJECT)}`, purpose: `Agent ${i}` }));
  fs.mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  updateRegistry(() => ({ version: 1, projects, agents }), configPath(env));
  const users = Array.from({ length: 5 }, (_, i) => String(1000 + i));
  for (const agent of agents) {
    const dir = stateDirOf(agent, env);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(join(dir, "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom: users, groups: { "-100": { requireMention: true, allowFrom: users } } }));
    const kind = guardKindOf(agent.engine);
    writeApproval(env, kind, agent.id, readProjection(kind, agent.id, { env }).projection, "measure");
  }
  const at = new Date(now).toISOString();
  saveTimers({ version: 1, timers: agents.map((agent, i) => ({
    id: `t-${i.toString(16).padStart(8, "0")}`, agent: agent.id, title: "Timer", prompt: "work", enabled: true, until: null, whenOffline: "skip",
    schedule: { kind: "interval", everyMinutes: 60, anchor: at }, createdAt: at, createdBy: "operator", nextFireAt: new Date(now + 3600_000).toISOString(),
  })) }, env);
}

async function measureAgents(from, count) {
  const home = fs.mkdtempSync(join(tmpdir(), "liver-state-"));
  let server = null;
  try {
    const env = measureEnv(home);
    await fillWorld(from, env, count);
    const { startServer } = await from("web-panel/server.mjs");
    const { launchAuthorization } = await from("web-panel/auth.mjs");
    const secret = "measure-secret";
    // Сверка кода меряется отдельно (measureCode): её чтения — не в счёт снимка.
    const started = await startServer({ env, port: 0, secret, samePeer: async () => true, startSupervisor: async () => {}, codeChanged: () => false });
    server = started.server;
    const base = `http://127.0.0.1:${started.port}`;
    const { url } = await (await fetch(`${base}/api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(secret).header } })).json();
    const entered = await fetch(url, { redirect: "manual" });
    const headers = { Cookie: entered.headers.get("set-cookie").split(";")[0], "X-CSRF-Token": /#k=(.+)$/.exec(entered.headers.get("location"))[1] };
    const ask = async () => {
      const at = performance.now();
      const response = await fetch(`${base}/api/state`, { headers });
      const body = await response.json();
      const ms = performance.now() - at;
      const approved = (body.agents ?? []).filter((agent) => agent.access?.guard?.state === "approved").length;
      if (approved !== count || body.timers?.length !== count) throw new Error(`state: ${response.status}, ${approved} approved agents and ${body.timers?.length} timers of ${count}`);
      return ms;
    };
    await ask();   // первый ответ грузит словари и каталоги
    const start = { ...counted };
    const times = [];
    for (let i = 0; i < REQUESTS; i++) times.push(await ask());
    const { reads, looks } = since(start);
    return { count, ...spread(times), reads: Math.round(reads / REQUESTS), looks: Math.round(looks / REQUESTS) };
  } finally {
    if (server) { server.closeAllConnections?.(); await new Promise((done) => server.close(done)); }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
}

async function measureCode(from) {
  const { watchCode } = await from("web-panel/build-stamp.mjs");
  let time = 0;
  const outdated = watchCode({ now: () => time });
  const check = async () => {
    time += 60_000;
    const start = { ...counted };
    const stall = await longestStall(outdated, CODE_CHECK_MS);
    return { stall, ...since(start) };
  };
  await check();   // первая сверка — разогрев
  const result = await check();
  if (outdated()) throw new Error("code check: the code did not change, but the answer is «outdated»");
  return result;
}

if (isMain(import.meta.url)) {
  try {
    const { root, agents, label } = parseArgs(process.argv.slice(2));
    const from = (path) => import(pathToFileURL(join(root, path)).href);
    countFs();
    const ms = (value) => `${value.toFixed(1)} ms`;
    for (const count of agents) {
      const r = await measureAgents(from, count);
      console.log(`panel state ${label}: ${r.count} agents: response ${ms(r.median)} (worst ${ms(r.max)}), ${r.reads} file reads, ${r.looks} stat/readdir`);
    }
    const code = await measureCode(from);
    console.log(`panel code check ${label}: thread blocked ${ms(code.stall)} at most, ${code.reads} file reads, ${code.looks} stat/readdir`);
  } catch (error) {
    console.error(`panel state measure failed: ${error.stack ?? error.message}`);
    process.exitCode = 1;
  }
}
