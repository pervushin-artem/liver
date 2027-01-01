// Стенд роутера чатов для tests/test-chat-router*.mjs: настоящий router.mjs, настоящий
// chat-mcp.mjs, поддельный Bot API на 127.0.0.1 и заглушка claude (tests/fixtures/fake-claude.mjs),
// которая честно поднимает MCP-сервер из --mcp-config. Ни настоящего токена, ни настоящих
// каталогов; у каждого стенда свои папка и порт — файлы тестов идут параллельно.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runRouter } from "../../claude-router/router.mjs";
import { startFakeBotApi } from "../fixtures/fake-bot-api.mjs";
import { removeTestDir } from "./cleanup.mjs";

const FAKE_CLAUDE = fileURLToPath(new URL("../fixtures/fake-claude.mjs", import.meta.url));
export const OWNER = 7001;
export const STRANGER = 7002;
export const GROUP = -1009001;
export const ME = "agent_one_bot";
export const OTHER = "agent_two_bot";

export async function waitFor(fn, ms = 15_000, what = "условие") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`не дождались: ${what}`);
}

export async function setup({ access, spec: specExtra = {}, env: envExtra = {}, guardEnrolled = false, profiles = null, before = () => {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "chat-router-"));
  const stateDir = join(root, "channels", "agent-a");
  const consoleHome = join(root, "console");
  const workDir = join(root, "project");
  for (const d of [stateDir, consoleHome, workDir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(stateDir, ".env"), "TELEGRAM_BOT_TOKEN=123456:TEST_TOKEN_NOT_REAL_000000\n");
  writeFileSync(join(stateDir, "access.json"), JSON.stringify(access ?? { dmPolicy: "allowlist", allowFrom: [String(OWNER), String(STRANGER)], groups: { [String(GROUP)]: { requireMention: false, allowFrom: [] } } }));
  writeFileSync(join(workDir, "readme.txt"), "project file\n");
  if (profiles) { mkdirSync(join(consoleHome, "agents", "agent-a"), { recursive: true }); writeFileSync(join(consoleHome, "agents", "agent-a", "chats.json"), JSON.stringify(profiles)); }
  const api = await startFakeBotApi({ username: ME });
  const fakeLog = join(root, "fake-claude.log");
  const env = {
    ...process.env, AGENT_CONSOLE_TEST: "1", AGENT_CONSOLE_TELEGRAM_API: api.url, FAKE_CLAUDE_HOME: join(root, "fake-home"), FAKE_CLAUDE_LOG: fakeLog,
    TELEGRAM_STATE_DIR: stateDir, TELEGRAM_BOT_TOKEN: "123456:SHOULD_NOT_LEAK_00000000", USERPROFILE: root,
    // Тесты могут идти из сессии агента с 2FA: её режим и список сюда не попадают.
    TELEGRAM_ACCESS_MODE: "", TELEGRAM_APPROVED_ACCESS: "",
    // Как лаунчер после сверки: расширенные профили — только отсюда.
    TELEGRAM_APPROVED_CHATS: JSON.stringify({ full: Object.entries(profiles?.chats ?? {}).filter(([, v]) => v.profile === "full").map(([k]) => k) }), ...envExtra,
  };
  const spec = {
    agentId: "agent-a", workDir, stateDir, consoleHome, model: "claude-sonnet-5-5", rolePrompt: "Роль: тестовый агент.", guide: "Памятка.",
    ownerUserId: String(OWNER), guardEnrolled, baseSettings: { permissions: { allow: [], deny: ["Read(//x/other-project/**)"] } },
    claudeCommand: [process.execPath, FAKE_CLAUDE], pollTimeoutSeconds: 1, dispatchMs: 50, stopGraceMs: 3000,
    chatRouting: { idleMinutes: 10, maxLiveChats: 3, botLoop: { debounceMs: 0 } }, ...specExtra,
  };
  before({ root, stateDir, consoleHome, workDir }); // что лежит на диске до запуска роутера
  const router = await runRouter(spec, { env });
  const turns = () => (existsSync(fakeLog) ? readFileSync(fakeLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  return {
    root, stateDir, consoleHome, workDir, api, router, turns, spec, env,
    async close() {
      await this.router.stop();
      await api.close();
      // Windows ещё миг держит рабочую папку снятой сессии (EBUSY). Повторы ограничены:
      // процесс, который так и не завершился, тест обязан показать.
      removeTestDir(root);
    },
  };
}

export const dm = (from, text, extra = {}) => ({ message: { message_id: Math.floor(Math.random() * 1e6), date: 1, chat: { id: from, type: "private" }, from: { id: from, is_bot: false, username: `u${from}` }, text, ...extra } });
export const grp = (text, extra = {}) => ({ message: { message_id: Math.floor(Math.random() * 1e6), date: 1, chat: { id: GROUP, type: "supergroup", title: "Тестовая группа" }, from: { id: OWNER, is_bot: false }, text, ...extra } });
export const DO = (obj) => `DO ${JSON.stringify(obj)}`;
export const sentTo = (api, chatId) => api.sent().filter((b) => String(b.chat_id) === String(chatId));
