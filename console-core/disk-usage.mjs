// Сколько места занимают агенты (просьба владельца 02.12.2026: «больше года работаю, места
// мало, а данные спрятаны»). Только считает: ничего не открывает и не удаляет.
//
// Данные агента — это его каталог состояния (токен, доступ, файлы из чатов, ленты) и записи
// разговоров, которые ведут сами Claude Code (~/.claude/projects/<папка>/<сессия>.jsonl) и
// Codex (~/.codex/sessions/<год>/<месяц>/<день>/rollout-…-<поток>.jsonl). Чьи записи —
// по номерам сессий и потоков, которые агент хранит у себя. Остальное — «прочее»: ваши
// собственные сессии и сессии удалённых агентов.

import { lstat, readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { loadConfig } from "./config.mjs";
import { chatsDirOf, engineOf, isEngine } from "./engines.mjs";
import { agentRoots, configPath, consoleHome, secretaryRoot, stateDirOf } from "./paths.mjs";

const ID = /^[0-9a-f-]{16,64}$/i;

/** Размер дерева без перехода по ссылкам. Нечитаемое пропускается и считается. */
export async function treeSize(path) {
  let bytes = 0;
  let files = 0;
  let skipped = 0;
  const walk = async (p) => {
    let info;
    try { info = await lstat(p); } catch { skipped++; return; }
    if (info.isSymbolicLink()) return;
    if (info.isFile()) { bytes += info.size; files++; return; }
    if (!info.isDirectory()) return;
    let names;
    try { names = await readdir(p); } catch { skipped++; return; }
    for (const name of names) await walk(join(p, name));
  };
  await walk(path);
  return { bytes, files, skipped };
}

async function readText(file) {
  try { return (await readFile(file, "utf8")).trim(); } catch { return ""; }
}

/** Номера сессий Claude агента: общая (и отложенная) и сессии его чатов. */
export async function claudeSessionIds(stateDir) {
  const ids = new Set();
  for (const name of ["session.id", "session.shared.id"]) {
    const id = await readText(join(stateDir, name));
    if (ID.test(id)) ids.add(id.toLowerCase());
  }
  let chats = [];
  try { chats = await readdir(chatsDirOf(stateDir, "claude")); } catch { /* чатов нет */ }
  for (const chat of chats) {
    const id = await readText(join(chatsDirOf(stateDir, "claude", chat), "session.id"));
    if (ID.test(id)) ids.add(id.toLowerCase());
  }
  return ids;
}

/**
 * Потоки Codex агента: нынешний и прежний, общий, отложенный на время «сессии на чат»
 * (state.shared), отложенные навсегда (state.retiredThreadIds) и потоки чатов
 * (state/chats/<ключ>/thread.json).
 */
export async function codexThreadIds(stateDir) {
  const ids = [];
  try {
    const state = JSON.parse(await readFile(join(stateDir, "state", "state.json"), "utf8"));
    ids.push(state.threadId, state.previousThreadId, state.shared?.threadId, state.shared?.previousThreadId, ...(Array.isArray(state.retiredThreadIds) ? state.retiredThreadIds : []));
  } catch { /* состояния нет */ }
  let chats = [];
  try { chats = await readdir(chatsDirOf(stateDir, "codex")); } catch { /* чатов нет */ }
  for (const chat of chats) {
    try {
      const thread = JSON.parse(await readFile(join(chatsDirOf(stateDir, "codex", chat), "thread.json"), "utf8"));
      ids.push(thread.threadId, thread.previousThreadId);
    } catch { /* потока у чата нет */ }
  }
  return new Set(ids.filter((id) => typeof id === "string" && ID.test(id)).map((id) => id.toLowerCase()));
}

/** Файлы разговоров Claude: Map(номер сессии → байты), вместе с папкой сессии (подагенты). */
async function claudeTranscripts(root) {
  const out = new Map();
  let projects = [];
  try { projects = await readdir(root); } catch { return out; }
  for (const project of projects) {
    let names = [];
    try { names = await readdir(join(root, project)); } catch { continue; }
    for (const name of names) {
      const id = (name.endsWith(".jsonl") ? name.slice(0, -6) : name).toLowerCase();
      if (!ID.test(id)) continue;
      const { bytes } = await treeSize(join(root, project, name));
      out.set(id, (out.get(id) ?? 0) + bytes);
    }
  }
  return out;
}

/** Файлы потоков Codex: Map(номер потока → байты). */
async function codexRollouts(root) {
  const out = new Map();
  const walk = async (dir, depth) => {
    let names = [];
    try { names = await readdir(dir); } catch { return; }
    for (const name of names) {
      if (depth < 3) { await walk(join(dir, name), depth + 1); continue; }
      // rollout-<дата>T<время>-<поток>.jsonl: в дате и времени тоже цифры и дефисы, поэтому — ровно UUID в конце.
      const id = /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(name)?.[1]?.toLowerCase();
      if (!id) continue;
      try { out.set(id, (out.get(id) ?? 0) + (await lstat(join(dir, name))).size); } catch { /* исчез */ }
    }
  };
  await walk(root, 0);
  return out;
}

/**
 * Сводка: { roots: [{id, path, bytes}], agents: [{key, name, project, stateBytes, transcriptBytes}],
 * otherClaude, otherCodex, computedAt }. Байты записей агента входят и в общий размер их папки.
 */
export async function diskUsage({ env = process.env, now = Date.now } = {}) {
  const home = env.USERPROFILE || homedir();
  const claudeProjects = join(String(env.CLAUDE_CONFIG_DIR ?? "").trim() || join(home, ".claude"), "projects");
  const codexSessions = join(String(env.CODEX_HOME ?? "").trim() || join(home, ".codex"), "sessions");
  const [place] = agentRoots(env);
  const roots = [
    { id: "console", path: consoleHome(env) },
    ...(place.depth === 2 ? [{ id: "agents", path: place.root }]
      : agentRoots(env).map((r) => ({ id: `${r.engine}-agents`, path: r.root }))),
    { id: "secretary", path: secretaryRoot(env) },
    { id: "claude-transcripts", path: claudeProjects },
    { id: "codex-transcripts", path: codexSessions },
  ];
  for (const root of roots) root.bytes = (await treeSize(root.path)).bytes;
  const [claudeFiles, codexFiles] = [await claudeTranscripts(claudeProjects), await codexRollouts(codexSessions)];
  const claimed = { claude: new Set(), codex: new Set() };
  const agents = [];
  for (const agent of (loadConfig(configPath(env))?.agents ?? []).filter((a) => isEngine(a.engine))) {
    // Записи разговора — там, где их держит ведущий движка: rollout Codex или транскрипт Claude.
    const codex = engineOf(agent.engine).harness === "codex";
    const stateDir = stateDirOf(agent, env);
    const ids = codex ? await codexThreadIds(stateDir) : await claudeSessionIds(stateDir);
    const files = codex ? codexFiles : claudeFiles;
    let transcriptBytes = 0;
    for (const id of ids) {
      if (!files.has(id)) continue;
      transcriptBytes += files.get(id);
      claimed[codex ? "codex" : "claude"].add(id);
    }
    agents.push({ key: `${agent.engine}:${agent.id}`, name: agent.id, purpose: agent.purpose ?? "", project: agent.project ?? null,
      stateBytes: (await treeSize(stateDir)).bytes, transcriptBytes, stateDir: basename(stateDir) });
  }
  const rest = (files, used) => [...files].filter(([id]) => !used.has(id)).reduce((sum, [, bytes]) => sum + bytes, 0);
  agents.sort((a, b) => b.stateBytes + b.transcriptBytes - (a.stateBytes + a.transcriptBytes));
  return { computedAt: new Date(now()).toISOString(), roots, agents, otherClaude: rest(claudeFiles, claimed.claude), otherCodex: rest(codexFiles, claimed.codex) };
}
