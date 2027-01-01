// Картинки документации и страницы проекта (docs/images) на ВЫДУМАННЫХ данных: снимки панели,
// иллюстрация переписки, картинка предпросмотра ссылки. Временная папка, ненастоящие проекты,
// агенты, токены и id; настоящий реестр, агенты и подписки не участвуют.
//   node tools/readme-screenshots.mjs [папка для картинок]
// Снимает машина GitHub: .github/workflows/images.yml. Нужен Chrome или Edge.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { withBrowser } from "./headless-browser.mjs";

// Часовой пояс, в котором сейчас около двух часов дня: на «Расписании» видны и прошедшие, и
// предстоящие запуски, когда бы ни снимали.
const shift = 14 - new Date().getUTCHours();
process.env.TZ = `Etc/GMT${shift > 0 ? "-" : "+"}${Math.abs(shift)}`;

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = process.argv[2] ?? join(repo, "docs", "images");
const home = mkdtempSync(join(tmpdir(), "liver-shots-"));
const env = {
  AGENT_CONSOLE_HOME: join(home, "console"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(home, "claude"),
  AGENT_CONSOLE_CODEX_CHANNELS: join(home, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(home, "secretary"), USERPROFILE: home,
  // И домашние папки программ: вход и расход подписки этой машины на снимок не попадают.
  HOME: home, CODEX_HOME: join(home, ".codex"),
};
const browserEnv = { ...process.env }; // браузеру — его настоящая домашняя папка
Object.assign(process.env, env); // модулям, что берут окружение по умолчанию
const load = (path) => import(pathToFileURL(join(repo, path)).href);
const { engineIdOf, engineOfAgent } = await load("console-core/engines.mjs");
const { startServer } = await load("web-panel/server.mjs");
const { launchAuthorization } = await load("web-panel/auth.mjs");
const { beginEnrollment, confirmEnrollment, snapshotAll } = await load("console-core/guard.mjs");
const { base32Decode, totp } = await load("console-core/totp.mjs");
const { codexTokenPath } = await load("console-core/codex-token.mjs");
const { writeLanguage } = await load("console-core/i18n.mjs");
const { addTimer, claimDaemon, historyFile, timersDir, timersFile } = await load("console-core/timers.mjs");
const { chatIllustration, socialPreview } = await load("tools/readme-chat.mjs");

const LANGS = ["en", "ru"];
const OWNER = "100000001";
const TOKEN = (n) => `12345678${n}:AAFakeTokenForScreenshotsOnly_000000000`;
// Выдуманные названия — на языке снимка.
const NAMES = {
  en: {
    shop: "Online shop", trips: "Trips", support: "Support", content: "Content", images: "Images", planner: "Trip planner", you: "you",
    plan: "Weather today", inbox: "Overnight questions from customers", orders: "New orders", photos: "Pictures for new products", prices: "Check prices and stock", report: "Evening report",
  },
  ru: {
    shop: "Интернет-магазин", trips: "Путешествия", support: "Поддержка", content: "Контент", images: "Картинки", planner: "Поездки", you: "вы",
    plan: "Погода на день", inbox: "Вопросы покупателей за ночь", orders: "Новые заказы", photos: "Новые картинки", prices: "Проверить цены", report: "Итоги дня",
  },
};
const projects = [
  { id: "shop", workDir: join(home, "work", "shop") },
  { id: "trips", workDir: join(home, "work", "trips") },
];
const agents = [
  { id: "shop-support", engine: "claude", project: "shop", name: "support", defaultModel: "claude-sonnet-5-6", state: "working", minutes: 1 },
  { id: "shop-content", engine: "claude", project: "shop", name: "content", defaultModel: "claude-opus-5-6", state: "idle", minutes: 6 },
  { id: "shop-images", engine: "codex", project: "shop", name: "images", state: "sleeping", minutes: 95 },
  { id: "trips-planner", engine: "claude", project: "trips", name: "planner", defaultModel: "claude-sonnet-5-6", chatRouting: { mode: "per-chat" }, state: "idle", minutes: 12 },
];
// Таймеры: каждый день в этот час.
const timers = [["trips-planner", "plan", 8], ["shop-support", "inbox", 9], ["shop-support", "orders", 12], ["shop-images", "photos", 16], ["shop-content", "prices", 18], ["shop-support", "report", 20]];

function writeConfig(names) {
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({
    version: 1, panelTitle: "Liver",
    projects: projects.map((p) => ({ ...p, name: names[p.id] })),
    agents: agents.map(({ name, state, minutes, ...a }) => ({ ...a, purpose: names[name] })),
  }, null, 2));
}

function writeAgentDirs() {
  for (const dir of [env.AGENT_CONSOLE_HOME, ...projects.map((p) => p.workDir)]) mkdirSync(dir, { recursive: true });
  agents.forEach((a, i) => {
    const dir = join(env[engineOfAgent(a).channelsEnv], a.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} }));
    if (engineOfAgent(a).tokenStore === "env-file") writeFileSync(join(dir, ".env"), `TELEGRAM_BOT_TOKEN=${TOKEN(i)}\n`);
    // Панель смотрит только, что файл есть и похож на шифр; расшифровывать его здесь некому.
    else {
      const path = codexTokenPath(dir, { env });
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, path.endsWith(".dpapi") ? "0123456789abcdef0123456789abcdef" : TOKEN(i), { mode: 0o600 });
    }
  });
}

const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
function writeStatus(names) {
  mkdirSync(join(env.AGENT_CONSOLE_HOME, "runtime"), { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "runtime", "status.json"), JSON.stringify({
    version: 1, supervisor: { pid: process.pid, mode: "headless", startedAt: ago(240) }, writtenAt: new Date().toISOString(), sleepEnabled: true, notice: null,
    agents: agents.map((a, i) => {
      const kind = engineIdOf(a);
      const asleep = a.state === "sleeping";
      return {
        key: `${kind}:${a.id}`, kind, name: a.id, role: names[a.name], model: a.defaultModel ?? "gpt-6.2-sol", project: a.project, state: a.state, label: a.state,
        since: ago(a.minutes), sinceApprox: false, lastActivity: ago(a.minutes), pid: asleep ? null : 4000 + i, memoryMb: asleep ? 0 : 420,
        disabled: false, outsideTab: false,
        chats: a.chatRouting ? [{ key: `dm-${OWNER}`, label: names.you, profile: "full", state: "idle", queue: 0, lastActivity: ago(a.minutes) }] : null,
      };
    }),
  }));
}

/** Таймеры на языке снимка; прошедшие сегодня — сработали вовремя. */
function writeTimers(names) {
  rmSync(timersFile(env), { force: true });
  rmSync(timersDir(env), { recursive: true, force: true });
  claimDaemon(env); // «планировщик таймеров работает»
  const midnight = new Date(new Date().setHours(0, 0, 0, 0));
  for (const [agent, name, hour] of timers) {
    const schedule = { kind: "cron", expression: `0 ${hour} * * *`, timeZone: process.env.TZ };
    const timer = addTimer({ agent, title: names[name], prompt: names[name], schedule }, { env, caller: { kind: "operator" } });
    const due = new Date(midnight.getTime() + hour * 3_600_000).toISOString();
    if (Date.parse(due) > Date.now()) continue;
    mkdirSync(dirname(historyFile(agent, env)), { recursive: true });
    writeFileSync(historyFile(agent, env), `${JSON.stringify({ timerId: timer.id, title: timer.title, status: "delivered", at: due, scheduledFor: due, eventId: `${timer.id}-${hour}`, detail: "" })}\n`, { flag: "a" });
  }
}

/** Включить второй фактор, как владелец: секрет, код, одобрение нынешних списков. */
function enroll() {
  const now = Date.now();
  const { secret } = beginEnrollment(env, { ownerUserId: OWNER, now });
  const key = base32Decode(secret);
  confirmEnrollment(env, totp(key, now / 1000 - 30), now);
  snapshotAll({ env, code: totp(key, now / 1000), now });
}

// Память — тоже выдуманная: процессов с этими номерами нет.
const GB = 1024 ** 3;
const awake = agents.flatMap((a, i) => (a.state === "sleeping" ? [] : [{ pid: 4000 + i, ppid: 1, created: null, name: "agent", bytes: (0.5 + i * 0.05) * GB }]));
const memory = {
  machine: () => ({ totalBytes: 16 * GB, freeBytes: 9.5 * GB }),
  snapshots: { take: async () => ({ metric: "rss", costMs: 1, rows: awake, measure: (pids) => new Map(pids.map((pid) => [pid, { bytes: awake.find((p) => p.pid === pid).bytes, command: "agent" }])) }), close() {} },
};

const SECRET = "screenshots-only-secret-0123456789";
writeAgentDirs();
writeConfig(NAMES.en);
writeStatus(NAMES.en);
const { server, port } = await startServer({
  env, port: 0, secret: SECRET, startSupervisor: async () => {}, codeChanged: () => false, memory,
  accounts: { status: async () => ({ claude: { installed: true, connected: true, plan: "max" }, codex: { installed: true, connected: true, plan: "plus" } }) },
  updater: { check: async () => ({ supported: false, available: false }), apply: async () => { throw new Error("обновлений здесь нет"); } },
});
mkdirSync(outDir, { recursive: true });
const file = (name) => join(outDir, `${name}.png`);

try {
  await withBrowser(async (newPage) => {
    /** Страница панели на языке lang, готовая к снимку. */
    async function panel(lang, route, height, width = 1200) {
      writeLanguage(env, lang);
      writeConfig(NAMES[lang]);
      writeStatus(NAMES[lang]);
      writeTimers(NAMES[lang]);
      const issued = await fetch(`http://127.0.0.1:${port}/api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(SECRET).header } });
      const page = await newPage({ width, height });
      await page.open((await issued.json()).url);
      await page.until('typeof routePath !== "undefined" && routePath === "/"');
      await page.until("Boolean(accounts)");
      await page.run('document.documentElement.style.scrollbarGutter = "auto"'); // полосы прокрутки на снимке нет — и места под неё тоже
      if (route !== "/") await page.run(`location.hash = ${JSON.stringify(`#${route}`)}`);
      await page.until(`routePath === ${JSON.stringify(route)}`);
      return page;
    }

    // Окно с QR-кодом — пока защита ещё не включена.
    for (const lang of LANGS) {
      const page = await panel(lang, "/", 760);
      await page.until(`Boolean(document.querySelector('[data-act="enroll"]'))`);
      await page.run(`document.querySelector('[data-act="enroll"]').click()`);
      await page.run(`document.querySelector(".enroll-dialog .ob-form input").value = "${OWNER}"`);
      await page.run(`document.querySelector(".enroll-dialog .ob-form button.primary").click()`);
      await page.until(`document.querySelector(".enroll-dialog img.qr")?.complete`);
      await page.shot(file(`panel-protection-${lang}`), { around: ".enroll-dialog", margin: 28 });
      await page.close();
    }
    enroll();
    for (const lang of LANGS) {
      const overview = await panel(lang, "/", 600, 1280);
      await overview.until(`document.querySelectorAll("#view .row").length > 4`);
      await overview.shot(file(`panel-${lang}`));
      await overview.close();

      const schedule = await panel(lang, "/schedule", 780);
      await schedule.until(`document.querySelector("#view").innerText.includes(${JSON.stringify(NAMES[lang].report)})`);
      await schedule.shot(file(`panel-schedule-${lang}`));
      await schedule.close();

      const wizard = await panel(lang, "/new-agent", 1160);
      await wizard.until(`Boolean(document.querySelector('.choice[data-engine="claude"]'))`);
      await wizard.run(`document.querySelector('.choice[data-engine="claude"]').click()`);
      await wizard.shot(file(`panel-new-agent-${lang}`), { around: ".wz", margin: 28 });
      await wizard.close();
    }

    // Страницы без сервера: переписка (светлая и тёмная) и предпросмотр ссылки.
    async function still(name, html, size) {
      const source = join(home, `${name}.html`);
      writeFileSync(source, html);
      const page = await newPage(size);
      await page.open(pathToFileURL(source).href);
      await page.shot(file(name));
      await page.close();
    }
    for (const lang of LANGS) {
      await still(`telegram-${lang}`, chatIllustration(lang), { width: 1200, height: 596 });
      await still(`telegram-${lang}-dark`, chatIllustration(lang), { width: 1200, height: 596, dark: true });
    }
    await still("social-preview", socialPreview(readFileSync(file("panel-en")).toString("base64")), { width: 1280, height: 640, scale: 1 });
  }, { env: { ...browserEnv, TZ: process.env.TZ } });
} finally {
  server.closeAllConnections();
  server.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
