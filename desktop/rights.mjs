// С какими правами эта копия программы и что ей делать до своего окна (Windows; решает startRole,
// console-core/elevation.mjs). Права администратора — у сервера панели, службы и агентов, у окна — обычные: иначе
// программы человека не могли бы с ним работать, а движок страниц работал бы администратором.
// - server — запустила задача Планировщика: поднять сервер и службу её правами и выйти, окна нет;
// - plain — запустили с правами администратора: открыть Liver обычными правами и выйти;
// - window — открывать окно. Не вышло с обычными правами — тоже: окно с правами лучше, чем никакого.

import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { PLAIN_ARG, VIA_TASK_ARG, startRole } from "../console-core/elevation.mjs";
import { launchFromDesktop } from "../console-core/platform/window-rights.mjs";
import { raisePanel } from "./panel-link.mjs";

const here = dirname(fileURLToPath(import.meta.url));

/** args — параметры после папки программы. → true — эта копия своё сделала, ей выходить. */
export async function settleRights({ args, env = process.env, electronPath = process.execPath, log = (line) => console.error(line), role = startRole, raise = raisePanel, launch = launchFromDesktop } = {}) {
  // Проверочная копия (LIVER_TEST_REPORT, LIVER_CAPTURE) — всегда окно: переменных она бы другой не передала.
  if (env.LIVER_TEST_REPORT || env.LIVER_CAPTURE) return false;
  const what = role({ args, env });
  if (what === "server") {
    // Окна здесь не будет и при сбое: тот, кто запустил задачу, ждёт сервер и, не дождавшись, поднимет его сам.
    try { await raise({ electronPath, env }); } catch (error) { log(`server: ${error.message}`); }
    return true;
  }
  if (what !== "plain") return false;
  try {
    launch(electronPath, [here, ...args.filter((arg) => arg !== VIA_TASK_ARG), PLAIN_ARG], { cwd: here, env });
    return true;
  } catch (error) {
    log(`window: not opened with ordinary rights: ${String(error.stderr || error.message).trim()}`);
    return false;
  }
}
