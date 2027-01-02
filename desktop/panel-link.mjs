// Ссылка входа в панель для окна программы Liver. Сервер панели и супервизор агентов —
// отдельные процессы Node, как при запуске из браузера (web-panel/open.mjs): окно
// программы можно закрыть, а агенты продолжают работать. Здесь только запуск open.mjs с
// --print-url и разбор его ответа — без Electron, чтобы проверялось обычными тестами.

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { panelTranslator } from "../console-core/i18n.mjs";
import { VIA_TASK_ARG } from "../console-core/platform/elevation.mjs";
import { bundledNode } from "../console-core/platform/bundled.mjs";

export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const LOGIN = /^http:\/\/127\.0\.0\.1:\d{1,5}\/login\?code=[A-Za-z0-9_-]+$/;

/** Ссылка входа из вывода open.mjs: последняя строка вида http://127.0.0.1:<порт>/login?code=…. */
export function parseLoginUrl(output) {
  const lines = String(output ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.reverse().find((l) => LOGIN.test(l)) ?? null;
}

/**
 * Node для open.mjs: в программе Electron свой node, но сервер панели должен жить
 * отдельно от окна, поэтому берётся принесённый с Liver (runtime/node), иначе системный
 * (`node` из PATH), а без него — сам Electron в режиме Node (ELECTRON_RUN_AS_NODE).
 */
export function nodeCommand({ electronPath = null, env = process.env, bundled = bundledNode() } = {}) {
  const node = String(env.LIVER_NODE ?? "").trim() || bundled || "node";
  return { program: node, fallback: electronPath ? { program: electronPath, env: { ELECTRON_RUN_AS_NODE: "1" } } : null };
}

/** open.mjs с параметрами args; → его вывод. */
function runOpen(program, extraEnv, { args, repo, env, timeoutMs }) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(program, [join(repo, "web-panel", "open.mjs"), ...args], {
      cwd: repo, env: { ...env, ...extraEnv }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(panelTranslator(env)("desktop.link.timeout"))); }, timeoutMs);
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { err += c; });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolveRun(out);
      else reject(new Error(err.trim().split(/\r?\n/).at(-1) || panelTranslator(env)("desktop.link.no_url", { code })));
    });
  });
}

/** Больше, чем open.mjs ждёт сервер от задачи Планировщика и потом от себя (web-panel/open-panel.mjs). */
const OPEN_MS = 90_000;

async function open(args, { repo = REPO, env = process.env, electronPath = null, timeoutMs = OPEN_MS } = {}) {
  const { program, fallback } = nodeCommand({ electronPath, env });
  try {
    return await runOpen(program, {}, { args, repo, env, timeoutMs });
  } catch (error) {
    if (error.code !== "ENOENT" || !fallback) throw error;
    return runOpen(fallback.program, fallback.env, { args, repo, env, timeoutMs });
  }
}

/** Поднять панель (если не поднята) и получить одноразовую ссылку входа. */
export async function panelLoginUrl(options = {}) {
  const url = parseLoginUrl(await open(["--print-url"], options));
  if (!url) throw new Error(panelTranslator(options.env)("desktop.link.no_url", { code: 0 }));
  return url;
}

/** Поднять сервер и службу правами этого процесса: его запустила задача Планировщика (desktop/rights.mjs). */
export const raisePanel = (options = {}) => open(["--no-browser", VIA_TASK_ARG], options);
