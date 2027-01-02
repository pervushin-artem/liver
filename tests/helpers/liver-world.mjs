// Панель во временной папке для проверок /liver: один агент с владельцем, снимок службы, очередь её команд
// и ответы на них. Bot API — fakeApi (вызов в этом же процессе) или fixtures/fake-bot-api.mjs (по сети).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeBotToken } from "../../console-core/envfile.mjs";
import { writeLanguage } from "../../console-core/i18n.mjs";
import { stateDirOf } from "../../console-core/paths.mjs";
import { cleanEnv } from "./clean-machine.mjs";
import { cleanAll, removeTestDir } from "./cleanup.mjs";

export const OWNER = "7001";
export const GUEST = "7002";
export const GROUP = "-1009001";
export const AGENT = Object.freeze({ id: "cook", engine: "claude", project: "life", purpose: "Cook" });

/** agents — записи реестра, people — список доступа каждого, apiUrl — поддельный Bot API. */
export function liverWorld(t, { agents = [AGENT], people = [OWNER], apiUrl = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "liver-tg-"));
  const closers = []; // что держит папку — закрывается до её уборки: after() узла идёт в порядке записи
  t.after(() => cleanAll([...closers.reverse(), () => removeTestDir(dir)]));
  const env = { ...cleanEnv(dir), AGENT_CONSOLE_TEST: "1", ...(apiUrl ? { AGENT_CONSOLE_TELEGRAM_API: apiUrl } : {}) };
  const home = env.AGENT_CONSOLE_HOME;
  const runtime = join(home, "runtime");
  mkdirSync(runtime, { recursive: true });
  writeLanguage(env, "en");
  writeFileSync(join(home, "config.json"), JSON.stringify({ version: 1, projects: [{ id: "life", name: "Home", workDir: join(dir, "w") }], agents }));
  const allow = (agent, list) => writeFileSync(join(stateDirOf(agent, env), "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom: list, groups: {} }));
  for (const agent of agents) {
    mkdirSync(stateDirOf(agent, env), { recursive: true });
    allow(agent, people);
    writeBotToken(stateDirOf(agent, env), `1234567:${agent.id.padEnd(35, "A")}`);
  }
  const commandsDir = join(runtime, "commands");
  const all = () => (existsSync(commandsDir) ? readdirSync(commandsDir).filter((n) => n.endsWith(".json")).map((n) => JSON.parse(readFileSync(join(commandsDir, n), "utf8"))) : []);
  const isCheck = (command) => String(command.value).startsWith("check:");
  return {
    dir, env, home, allow, stateDir: stateDirOf(agents[0], env),
    /** Закрыть до уборки папки. */
    closing: (fn) => { closers.push(fn); },
    /** Снимок службы; states — «ключ агента → состояние». */
    service(states = {}, { pid = process.pid, sleep = true } = {}) {
      writeFileSync(join(runtime, "status.json"), JSON.stringify({
        writtenAt: new Date().toISOString(), supervisor: { pid, mode: "test" }, sleepEnabled: sleep,
        agents: Object.entries(states).map(([key, state]) => ({ key, kind: key.split(":")[0], name: key.split(":")[1], state })),
      }));
    },
    /** Что отдано службе; проверка новой версии ничего не меняет и считается отдельно. */
    commands: () => all().filter((c) => !isCheck(c)),
    checks: () => all().filter(isCheck),
    answer(id, ok, message = "") {
      mkdirSync(join(runtime, "results"), { recursive: true });
      writeFileSync(join(runtime, "results", `${id}.json`), JSON.stringify({ id, ok, message, at: new Date().toISOString() }));
    },
  };
}

/** Bot API вызовом: of(method) — что отправлено; lastId — номер последнего сообщения. */
export function fakeApi() {
  const calls = [];
  let next = 500;
  return {
    calls,
    get lastId() { return next; },
    of: (method) => calls.filter((c) => c.method === method).map((c) => c.payload),
    async call(method, payload) {
      calls.push({ method, payload });
      return method === "sendMessage" ? { message_id: ++next, date: 1, chat: { id: Number(payload.chat_id) }, text: payload.text } : true;
    },
  };
}

let nextId = 1;
/** Команда боту от человека from — в личке или в чате chat. */
export const command = (from, text = "/liver", chat = { id: Number(from), type: "private" }) => ({
  message_id: nextId++, date: 1, chat, from: { id: Number(from), is_bot: false }, text, entities: [{ type: "bot_command", offset: 0, length: text.length }],
});
export const press = (data, { from = OWNER, chat = OWNER, type = "private", messageId } = {}) => ({
  id: `cq${nextId++}`, from: { id: Number(from), is_bot: false }, data, message: { message_id: messageId, date: 1, chat: { id: Number(chat), type } },
});
export const buttons = (payload) => (payload?.reply_markup?.inline_keyboard ?? []).flat();
