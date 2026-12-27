// Сессия Claude одного чата: настройки, командная строка, разбор stream-json, самопроверка.
//
// Всё, что здесь сказано о поведении claude -p, проверено исполнением (docs/ЧАТЫ.md, S0):
// - пользовательские настройки в сессию НЕ попадают (`--setting-sources project,local`):
//   иначе подгрузился бы включённый у пользователя Telegram-плагин — второй опрос токена (A16);
// - MCP-серверы — только наш (`--strict-mcp-config`), по той же причине;
// - невалидный блок permissions молча пропадает вместе с запретами (A3′). Поэтому режим
//   сессии выбран так, чтобы без настроек он был ДРУГИМ, и каждый `system/init` сверяется:
//   режим, список MCP, обязательные и запрещённые инструменты, id сессии. Расхождение —
//   сессия снимается, чат получает isolation-blocked, сообщения ему не отдаются;
// - снимок системного промпта выключен (A15): иначе блок чата при --resume не менялся бы.

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";

import { claudeAllowPath, claudeDenyPath } from "../console-core/platform/paths.mjs";
import { TREE_SPAWN, killTree } from "../console-core/platform/processes.mjs";
import { guardTag } from "../console-core/telegram-content.mjs";
import { writeJson } from "./chat-store.mjs";
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке

export const CHAT_TOOLS = ["reply", "react", "edit_message", "download_attachment", "chat_history", "make_pdf", "send_poll", "stop_poll", "run"];
// Только у лички владельца: его агент показывает ему все свои чаты (owner-history.mjs).
export { OWNER_TOOL_NAMES as OWNER_TOOLS } from "./owner-history.mjs";
import { OWNER_TOOL_NAMES as OWNER_TOOLS } from "./owner-history.mjs";
// Управление компьютером (computer.mjs) — тоже только в личке владельца.
export { COMPUTER_TOOLS } from "./computer.mjs";
import { COMPUTER_TOOLS } from "./computer.mjs";
const OWNER_ONLY = [...OWNER_TOOLS, ...COMPUTER_TOOLS];
export const PERMISSION_TOOL = "mcp__chat__permission";
// Каналы между сессиями и самостоятельное расписание: закрыты во всех сессиях чатов.
// SendMessage/ListAgents — прямой путь к другой сессии (A17); расписание сессии в -p
// не переживает её сон, а таймеры панели доставляет роутер.
export const DENIED_TOOLS_ALL = ["SendMessage", "ListAgents", "CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "RemoteTrigger", "PushNotification"];
// Ограниченный профиль сверх --restricted: подагенты, рабочие копии, сценарии.
export const DENIED_TOOLS_RESTRICTED = ["Task", "Workflow", "EnterWorktree", "ExitWorktree", "DesignSync"];
// Чего не должно быть в списке инструментов ограниченной сессии (их убирает --restricted).
export const CODE_TOOLS = ["Bash", "PowerShell", "Monitor"];
export const WEB_TOOLS = ["WebSearch", "WebFetch"];

// Файлы-секреты, закрытые чатам с ограниченным профилем: ключи, пароли, токены. Один
// список на оба пути — запреты Read сессии и файлы, которые роутер сам читает для
// reply/make_pdf (аудит 03.12.2026: запрет Read на них не действовал, и «приложи .env»
// уходило вложением).
export const SECRET_FILE_NAMES = [".env", ".env.*", "*.pem", "*.key", "*.p12", "*.pfx", "*.kdbx", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
  ".netrc", ".npmrc", ".pypirc", ".git-credentials", "credentials.json", "service-account*.json"];
export const SECRET_DIRS = [".ssh", ".aws", ".gnupg", ".docker", ".kube"];
const globRe = (glob) => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i");
const SECRET_NAME_RES = SECRET_FILE_NAMES.map(globRe);

/** Похож ли путь на файл-секрет (по имени файла или папке вроде .ssh). */
export function isSecretPath(path) {
  const parts = String(path).split(/[\\/]+/).filter(Boolean);
  const name = parts.at(-1) ?? "";
  return SECRET_NAME_RES.some((re) => re.test(name)) || parts.slice(0, -1).some((dir) => SECRET_DIRS.includes(dir.toLowerCase()));
}

/** Запреты Read для тех же секретов — ограниченному профилю. */
export const secretReadRules = () => [...SECRET_FILE_NAMES.map((n) => `Read(**/${n})`), ...SECRET_DIRS.map((d) => `Read(**/${d}/**)`)];
export const PROFILE_MODE = { full: "auto", restricted: "dontAsk" };

// Запрет и разрешение строятся по-разному: путь в правиле — шаблон (platform/paths.mjs).
const rulePath = (path) => claudeDenyPath(path);
const allowRules = (dir, ...tools) => {
  const path = claudeAllowPath(dir);
  return path === null ? [] : tools.map((tool) => `${tool}(${path}/**)`);
};

/** Каталог транскриптов Claude Code для рабочей папки: всё, кроме [A-Za-z0-9], — дефис. */
export function projectsDirFor(workDir, home) {
  return join(home, ".claude", "projects", resolve(workDir).replace(/[^A-Za-z0-9]/g, "-"));
}

/**
 * Настройки сессии чата. base — настройки агента от лаунчера (запреты изоляции проектов,
 * разрешения команд расхода и таймеров).
 */
export function buildChatSettings({ base = {}, profile, key, store, stateDir, siblings = [], foreignSessionIds = [], workDir, home, owner = false }) {
  const p = store.paths(key);
  const stateRule = rulePath(stateDir);
  const baseAllow = (base.permissions?.allow ?? []).filter((r) => typeof r === "string" && !r.toLowerCase().includes(stateRule.toLowerCase()));
  const baseDeny = (base.permissions?.deny ?? []).filter((r) => typeof r === "string");
  const allow = [
    ...(profile === "full" ? baseAllow : []),
    ...CHAT_TOOLS.map((t) => `mcp__chat__${t}`),
    ...(owner ? OWNER_ONLY.map((t) => `mcp__chat__${t}`) : []),
    ...allowRules(p.inbox, "Read"),
    // Поиск и чтение страниц в интернете — во всех профилях: без них агент в группе
    // отвечал «поиск закрыт» на простой вопрос (живой случай 02.11). Файлов компьютера
    // эти инструменты не касаются.
    ...WEB_TOOLS,
  ];
  // Своя папка файлов чата: туда агент пишет то, что отправит (игру, текст, HTML для
  // PDF). Без неё ограниченный чат не мог создать ни одного файла (живой случай 02.11).
  if (profile === "restricted") allow.push(...allowRules(p.memory, "Read", "Edit"), ...allowRules(p.outbox, "Read", "Edit"));
  const deny = [...baseDeny];
  const both = (dir) => [`Read(${dir}/**)`, `Edit(${dir}/**)`];
  deny.push(...both(rulePath(join(stateDir, "router"))), ...both(rulePath(join(stateDir, "inbox"))),
    // Переписка всех чатов бота: свою сессия читает только инструментом chat_history.
    ...both(rulePath(join(stateDir, "chat-log"))), ...both(rulePath(join(store.configRoot, ".."))));
  deny.push(`Read(${stateRule}/.env)`, `Edit(${stateRule}/.env)`, `Edit(${stateRule}/access.json)`);
  for (const sib of siblings) if (sib !== key) deny.push(...both(rulePath(store.paths(sib).dir)));
  const projects = projectsDirFor(workDir, home);
  deny.push(...both(rulePath(join(projects, "memory"))));
  for (const sid of foreignSessionIds) {
    deny.push(`Read(${rulePath(join(projects, `${sid}.jsonl`))})`, ...both(rulePath(join(projects, sid))));
  }
  deny.push(...DENIED_TOOLS_ALL);
  if (profile === "restricted") deny.push(...DENIED_TOOLS_RESTRICTED, ...secretReadRules());
  const settings = {
    _comment: "Собрано роутером чатов agent-console. Руками не править: перезапишется при следующем подъёме сессии.",
    permissions: { defaultMode: PROFILE_MODE[profile], allow: [...new Set(allow)], deny: [...new Set(deny)] },
    // Хуки проекта — команды без песочницы, и записать их может любой, кому доступна папка
    // проекта, в том числе агент Codex из песочницы. В -p они исполнялись даже в
    // недоверенной папке (2.1.332, исполнением). Проект это не отменяет: --settings главнее.
    // CLAUDE.md остаётся, а роутеру хуки не нужны.
    disableAllHooks: true,
  };
  if (profile === "full") settings.autoMemoryDirectory = p.memory;
  // Правила автоматического режима от лаунчера (письма агентам панели, свои таймеры): без них
  // проверка Claude Code останавливала письмо коллеге из лички владельца (живой случай
  // 26.12.2026). Только лички владельца: из чужих чатов писать коллегам нельзя (agent-mail.mjs).
  if (profile === "full" && owner && base.autoMode) settings.autoMode = base.autoMode;
  return settings;
}

/** Что обязано быть в system/init этой сессии. */
export function expectedInit({ profile, sessionId, owner = false }) {
  return {
    sessionId,
    permissionMode: PROFILE_MODE[profile],
    requiredTools: [...CHAT_TOOLS, ...(owner ? OWNER_ONLY : [])].map((t) => `mcp__chat__${t}`),
    // Инструменты владельца у чужой сессии — значит, настройки подменены: чат блокируется.
    forbiddenTools: [...(owner ? [] : OWNER_ONLY.map((t) => `mcp__chat__${t}`)), ...DENIED_TOOLS_ALL, ...(profile === "restricted" ? [...DENIED_TOOLS_RESTRICTED, ...CODE_TOOLS] : []), PERMISSION_TOOL],
  };
}

/** Сверка system/init. Возвращает список расхождений; пустой — сессия та, что задумана. */
export function verifyInit(init, expected) {
  const problems = [];
  if (!init || init.type !== "system" || init.subtype !== "init") return ["нет system/init"];
  if (init.session_id !== expected.sessionId) problems.push(`id сессии ${init.session_id} вместо ${expected.sessionId}`);
  if (init.permissionMode !== expected.permissionMode) problems.push(`режим ${init.permissionMode} вместо ${expected.permissionMode}: настройки сессии не применились`);
  const servers = Array.isArray(init.mcp_servers) ? init.mcp_servers : [];
  const names = servers.map((s) => s?.name);
  if (names.length !== 1 || names[0] !== "chat") problems.push(`MCP-серверы: ${names.join(", ") || "нет"} вместо одного chat`);
  else if (servers[0].status !== "connected") problems.push(`MCP chat: ${servers[0].status}`);
  const tools = Array.isArray(init.tools) ? init.tools : [];
  for (const t of expected.requiredTools) if (!tools.includes(t)) problems.push(`нет инструмента ${t}`);
  for (const t of expected.forbiddenTools) if (tools.includes(t)) problems.push(`есть запрещённый инструмент ${t}`);
  for (const t of tools) if (t.startsWith("mcp__") && !t.startsWith("mcp__chat__")) problems.push(`чужой MCP-инструмент ${t}`);
  return problems;
}

/** Окружение сессии: без токена, без маркеров родительской сессии, без секретов роутера. */
export function sessionEnv(parentEnv, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(parentEnv)) {
    if (/^(CLAUDE|ANTHROPIC_|MCP_TIMEOUT|TELEGRAM_|CHAT_ROUTER_|CHAT_SESSION_)/i.test(k)) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

// Инструкция — файлом, а не аргументом (2.1.332, исполнением): аргументы видны в списке
// процессов, а длинная лента чата не помещается в командную строку Windows
// (ENAMETOOLONG). Нет файла — claude не запускается, а не работает без роли.
export function buildArgs({ model, settingsFile, mcpFile, promptFile, sessionId, resume, profile, addDirs = [] }) {
  const args = [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--model", model,
    "--setting-sources", "project,local",
    "--settings", settingsFile,
    "--mcp-config", mcpFile, "--strict-mcp-config",
    "--permission-prompt-tool", PERMISSION_TOOL,
    "--system-prompt-snapshot", "off",
    "--append-system-prompt-file", promptFile,
    ...(resume ? ["--resume", sessionId] : ["--session-id", sessionId]),
  ];
  if (profile === "restricted") args.push("--restricted");
  for (const d of addDirs) args.push("--add-dir", d);
  return args;
}

/**
 * Поднять сессию. Возвращает объект с методами send(content), end(), kill() и событиями
 * через колбэки: onInit(problems), onResult(result), onExit(code, stderrTail), onActivity().
 */
export function startSession({
  command, args, cwd, env, mcpFile, mcpServer, secret, pipeName, expected, onInit, onResult, onExit, onActivity, log = () => {},
}) {
  writeJson(mcpFile, {
    mcpServers: {
      chat: { type: "stdio", command: mcpServer.command, args: mcpServer.args, env: { ...mcpServer.env, CHAT_ROUTER_PIPE: pipeName, CHAT_SESSION_SECRET: secret } },
    },
  });
  const [bin, ...pre] = command;
  // Своя группа: снимать сессию — вместе с её MCP-серверами (killTree).
  const child = spawn(bin, [...pre, ...args], { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], ...TREE_SPAWN });
  let stderr = "";
  let verified = false;
  let verdict = null;
  const verdictWaiters = [];
  child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-4000); });
  child.stdin.on("error", () => {});
  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    onActivity?.(event);
    if (event.type === "system" && event.subtype === "init") {
      const problems = verifyInit(event, expected);
      verified = problems.length === 0;
      if (verdict !== false) verdict = verified;
      for (const w of verdictWaiters.splice(0)) w(verdict);
      onInit?.(problems, event);
    } else if (event.type === "result") {
      onResult?.(event);
    }
  });
  let exited = false;
  const finish = (code) => {
    if (exited) return;
    exited = true;
    verdict = false;
    for (const w of verdictWaiters.splice(0)) w(false);
    onExit?.(code, stderr);
  };
  // Процесс не запустился (нет программы) — «exit» не придёт, только «error».
  child.on("error", (error) => { stderr += `\n${error.message}`; if (child.pid === undefined) finish(-1); });
  child.on("exit", finish);
  return {
    pid: child.pid,
    get verified() { return verified; },
    /** Дождаться сверки system/init: вызов инструмента может обогнать строку init в stdout. */
    waitVerified(timeoutMs = 10_000) {
      if (verdict !== null) return Promise.resolve(verdict);
      return new Promise((resolveWait) => {
        const t = setTimeout(() => resolveWait(false), timeoutMs);
        verdictWaiters.push((v) => { clearTimeout(t); resolveWait(v); });
      });
    },
    /** false — сессия уже закрывается: записанное в неё пропало бы. */
    send(content) {
      if (exited || child.stdin.destroyed || child.stdin.writableEnded) return false;
      child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`);
      return true;
    },
    end() { try { child.stdin.end(); } catch { /* уже закрыт */ } },
    kill() { killTree(child); log(`сессия pid ${child.pid} снята`); },
  };
}

export const newSecret = () => randomBytes(32).toString("hex");

// --- текст для сессии --------------------------------------------------------------

const attr = (v) => String(v ?? "").replace(/["<>\r\n]/g, "_");

/** Одно входящее сообщение как блок текста. Закрывающий тег в тексте обезврежен. */
export function formatInbound(item) {
  const meta = [`message_id="${attr(item.messageId)}"`, `user="${attr(item.user)}"`, `user_id="${attr(item.userId)}"`, `ts="${attr(item.ts)}"`];
  if (item.fromBot) meta.push('from_bot="true"');
  if (item.fromOwner) meta.push('from_owner="true"');
  const ad = item.addressing;
  if (ad) {
    meta.push(`addressed_to="${attr(ad.addressed_to)}"`);
    if (item.contextOnly) meta.push('context_only="true"');
    if (ad.reply_to_message_id) meta.push(`reply_to_message_id="${attr(ad.reply_to_message_id)}"`, `reply_to_author="${attr(ad.reply_to_author)}"`);
    if (ad.reply_quote) meta.push(`reply_quote="${attr(ad.reply_quote)}"`);
    if (ad.forwarded_from) meta.push(`forwarded_from="${attr(ad.forwarded_from)}"`);
    meta.push(`mentions="[${(ad.mentions ?? []).map(attr).join(",")}]"`);
  }
  if (item.reactions) meta.push(`reactions="${attr(item.reactions)}"`);
  if (item.imagePath) meta.push(`image_path="${attr(item.imagePath)}"`);
  if (item.attachment) {
    const a = item.attachment;
    meta.push(`attachment_kind="${attr(a.kind)}"`, `attachment_file_id="${attr(a.file_id)}"`);
    if (a.size !== undefined && a.size !== null) meta.push(`attachment_size="${attr(a.size)}"`);
    if (a.mime) meta.push(`attachment_mime="${attr(a.mime)}"`);
    if (a.name) meta.push(`attachment_name="${attr(a.name)}"`);
  }
  // Обезврежены и закрывающий, и открывающий тег: иначе текст собеседника мог бы
  // изобразить вложенный блок с чужими пометками (from_owner и т. п.).
  const body = guardTag(item.text, "chat-message");
  return `<chat-message ${meta.join(" ")}>\n${body}\n</chat-message>`;
}

/** Содержимое хода: текст сообщений и картинки блоками (A12). */
export function turnContent(items, { readImage = (p) => readFileSync(p) } = {}) {
  const blocks = [];
  for (const item of items) {
    blocks.push({ type: "text", text: item.system ? item.text : formatInbound(item) });
    if (item.imagePath && existsSync(item.imagePath)) {
      try {
        const bytes = readImage(item.imagePath);
        if (bytes.length <= 3_500_000) {
          const ext = item.imagePath.toLowerCase().split(".").pop();
          const media = { png: "image/png", gif: "image/gif", webp: "image/webp" }[ext] ?? "image/jpeg";
          blocks.push({ type: "image", source: { type: "base64", media_type: media, data: bytes.toString("base64") } });
        }
      } catch { /* картинку можно прочитать и по image_path */ }
    }
  }
  return blocks;
}
