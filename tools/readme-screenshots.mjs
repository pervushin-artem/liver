// Скриншоты панели для README (docs/images) на ВЫДУМАННЫХ данных: временная папка,
// ненастоящие проекты, агенты, токены и id. Настоящий реестр и агенты не участвуют.
//   node tools/readme-screenshots.mjs [папка для снимков]
// Нужен Chrome или Edge (console-core/platform/programs.mjs, browserCandidates).
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = process.argv[2] ?? join(repo, "docs", "images");
const home = mkdtempSync(join(tmpdir(), "liver-shots-"));
const env = {
  AGENT_CONSOLE_HOME: join(home, "console"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(home, "claude"),
  AGENT_CONSOLE_CODEX_CHANNELS: join(home, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(home, "secretary"), USERPROFILE: home,
  // И домашние папки программ: иначе Codex брал настоящий вход и расход подписки с этого компьютера.
  HOME: home, CODEX_HOME: join(home, ".codex"),
};
Object.assign(process.env, env); // и модулям, что берут окружение по умолчанию
const load = (path) => import(pathToFileURL(join(repo, path)).href);
const { engineIdOf, engineOfAgent } = await load("console-core/engines.mjs");
const { startServer } = await load("web-panel/server.mjs");
const { launchAuthorization } = await load("web-panel/auth.mjs");
const { beginEnrollment, confirmEnrollment, snapshotAll } = await load("console-core/guard.mjs");
const { base32Decode, totp } = await load("console-core/totp.mjs");
const { writeLanguage } = await load("console-core/i18n.mjs");
const { browserCandidates } = await load("console-core/platform/programs.mjs");
const { chatIllustration } = await import(pathToFileURL(join(repo, "tools", "readme-chat.mjs")).href);
const browser = browserCandidates().find((path) => existsSync(path));
if (!browser) throw new Error("нужен Chrome или Edge");

const OWNER = "100000001";
const TOKEN = (n) => `12345678${n}:AAFakeTokenForScreenshotsOnly_000000000`;
// Выдуманные названия — на языке снимка.
const NAMES = {
  en: { shop: "Online shop", trips: "Trips", support: "Customer support", content: "Product descriptions", images: "Product images", planner: "Trip planner", you: "you" },
  ru: { shop: "Интернет-магазин", trips: "Путешествия", support: "Поддержка клиентов", content: "Описания товаров", images: "Картинки товаров", planner: "Планировщик поездок", you: "вы" },
};
let names = NAMES.en;
const projects = [
  { id: "shop", workDir: join(home, "work", "shop") },
  { id: "trips", workDir: join(home, "work", "trips") },
];
const agents = [
  { id: "shop-support", engine: "claude", project: "shop", name: "support", defaultModel: "claude-sonnet-5-6" },
  { id: "shop-content", engine: "claude", project: "shop", name: "content", defaultModel: "claude-opus-5-6" },
  { id: "shop-images", engine: "codex", project: "shop", name: "images" },
  { id: "trips-planner", engine: "claude", project: "trips", name: "planner", defaultModel: "claude-sonnet-5-6", chatRouting: { mode: "per-chat" } },
];
function writeConfig() {
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({
    version: 1, panelTitle: "Liver",
    projects: projects.map((p) => ({ ...p, name: names[p.id] })),
    agents: agents.map(({ name, ...a }) => ({ ...a, purpose: names[name] })),
  }, null, 2));
}
for (const dir of [env.AGENT_CONSOLE_HOME, ...projects.map((p) => p.workDir)]) mkdirSync(dir, { recursive: true });
writeConfig();
agents.forEach((a, i) => {
  const dir = join(env[engineOfAgent(a).channelsEnv], a.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} }));
  if (engineOfAgent(a).tokenStore === "env-file") writeFileSync(join(dir, ".env"), `TELEGRAM_BOT_TOKEN=${TOKEN(i)}\n`);
  // Панель смотрит только, что файл есть и похож на шифр; расшифровывать его здесь некому.
  else writeFileSync(join(dir, "token.dpapi"), "0123456789abcdef0123456789abcdef");
});

let now = Date.now();
const { secret } = beginEnrollment(env, { ownerUserId: OWNER, now });
const key = base32Decode(secret);
confirmEnrollment(env, totp(key, now / 1000 - 30), now);
snapshotAll({ env, code: totp(key, now / 1000), now });

const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
function writeStatus() {
  const states = { "shop-support": ["working", 1], "shop-content": ["idle", 6], "shop-images": ["sleeping", 95], "trips-planner": ["idle", 12] };
  mkdirSync(join(env.AGENT_CONSOLE_HOME, "runtime"), { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "runtime", "status.json"), JSON.stringify({
    version: 1, supervisor: { pid: process.pid, mode: "headless", startedAt: ago(240) }, writtenAt: new Date().toISOString(), sleepEnabled: true, notice: null,
    agents: agents.map((a) => {
      const [state, minutes] = states[a.id];
      const kind = engineIdOf(a);
      return {
        key: `${kind}:${a.id}`, kind, name: a.id, role: names[a.name], model: a.defaultModel ?? "gpt-6.2-sol", project: a.project, state, label: state,
        since: ago(minutes), sinceApprox: false, lastActivity: ago(minutes), pid: state === "sleeping" ? null : 4000 + agents.indexOf(a), memoryMb: state === "sleeping" ? 0 : 420,
        disabled: false, outsideTab: false,
        chats: a.chatRouting ? [{ key: `dm-${OWNER}`, label: names.you, profile: "full", state: "idle", queue: 0, lastActivity: ago(12) }] : null,
      };
    }),
  }));
}

const SECRET = "screenshots-only-secret-0123456789";
const { server, port } = await startServer({ env, port: 0, secret: SECRET });
mkdirSync(outDir, { recursive: true });
try {
  for (const lang of ["en", "ru"]) {
    writeLanguage(env, lang);
    names = NAMES[lang];
    writeConfig();
    writeStatus();
    const issued = await fetch(`http://127.0.0.1:${port}/api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(SECRET).header } });
    const { url } = await issued.json();
    const profile = mkdtempSync(join(tmpdir(), "liver-shots-browser-"));
    const file = join(outDir, `panel-${lang}${process.env.SHOT_SUFFIX ?? ""}.png`);
    try {
      // Асинхронно: сервер панели — в этом же процессе, и синхронный запуск не дал бы ему ответить.
      await run(browser, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", `--user-data-dir=${profile}`,
        `--window-size=${process.env.SHOT_SIZE ?? "1680,520"}`, ...(process.env.SHOT_SCALE ? [`--force-device-scale-factor=${process.env.SHOT_SCALE}`] : []), "--virtual-time-budget=6000", `--screenshot=${file}`, url], { windowsHide: true, timeout: 90_000 });
      console.log("снимок:", file);
    } finally { try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* браузер ещё держит файл */ } }
  }
  // Иллюстрация переписки в Telegram — страница без сервера.
  for (const lang of ["en", "ru"]) {
    const page = join(home, `chat-${lang}.html`);
    writeFileSync(page, chatIllustration(lang));
    const profile = mkdtempSync(join(tmpdir(), "liver-shots-browser-"));
    const file = join(outDir, `telegram-${lang}${process.env.SHOT_SUFFIX ?? ""}.png`);
    try {
      await run(browser, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", `--user-data-dir=${profile}`,
        "--window-size=1200,590", `--screenshot=${file}`, pathToFileURL(page).href], { windowsHide: true, timeout: 90_000 });
      console.log("снимок:", file);
    } finally { try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* браузер ещё держит файл */ } }
  }
} finally {
  server.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
