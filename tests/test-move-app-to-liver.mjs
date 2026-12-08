// Переезд кода панели в Liver\app (install/move-app-to-liver.mjs): пути проектов, разговоры
// Claude Code, проверки до переноса. Служба и настоящий репозиторий не участвуют.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { claudeProjectKey, copyClaudeTranscripts, planApp, rebase, rebaseProjects } from "../install/move-app-to-liver.mjs";

test("имя папки разговоров Claude Code — как у самого Claude Code", () => {
  assert.equal(claudeProjectKey("C:\\Users\\user\\Desktop\\Работа\\agent-console"), "C--Users-user-Desktop--------agent-console");
  assert.equal(claudeProjectKey("C:\\Users\\user\\Desktop\\Liver\\app"), "C--Users-user-Desktop-Liver-app");
});

test("проекты внутри репозитория переезжают, прочие — нет", () => {
  const home = mkdtempSync(join(tmpdir(), "liver-app-"));
  try {
    const from = join(home, "old", "agent-console");
    const to = join(home, "Liver", "app");
    assert.equal(rebase(join(from, "sub"), from, to), join(to, "sub"));
    assert.equal(rebase(join(home, "other"), from, to), join(home, "other"));
    assert.equal(rebase(`${from}-copy`, from, to), `${from}-copy`, "соседняя папка с тем же началом имени — не внутри");
    for (const dir of [to, join(home, "other")]) mkdirSync(dir, { recursive: true });
    const config = { version: 1, panelTitle: "t", agents: [], projects: [
      { id: "panel", name: "Панель", workDir: from, isolation: "shared-user" },
      { id: "other", name: "Другой", workDir: join(home, "other"), isolation: "shared-user" },
    ] };
    const { config: next, changed } = rebaseProjects(config, from, to);
    assert.deepEqual(changed, ["panel"]);
    assert.equal(next.projects.find((p) => p.id === "panel").workDir, to);
    assert.equal(next.projects.find((p) => p.id === "other").workDir, join(home, "other"));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("разговоры Claude Code копируются под новое имя, оригинал и чужие папки на месте", () => {
  const home = mkdtempSync(join(tmpdir(), "liver-app-"));
  try {
    const from = join(home, "Работа", "agent-console");
    const to = join(home, "Liver", "app");
    const root = join(home, ".claude", "projects");
    const put = (dir, file, text) => { mkdirSync(join(root, dir), { recursive: true }); writeFileSync(join(root, dir, file), text); };
    put(claudeProjectKey(from), "s1.jsonl", "разговор");
    put(join(claudeProjectKey(from), "memory"), "MEMORY.md", "память");
    put(`${claudeProjectKey(from)}-sub`, "s2.jsonl", "вложенная папка");
    put(`${claudeProjectKey(from)}x`, "s3.jsonl", "другой проект");
    const copied = copyClaudeTranscripts({ env: { USERPROFILE: home }, from, to });
    assert.equal(copied.length, 1);
    assert.equal(readFileSync(join(root, claudeProjectKey(to), "memory", "MEMORY.md"), "utf8"), "память");
    assert.ok(!existsSync(join(root, `${claudeProjectKey(to)}-sub`)), "соседнюю папку от вложенной не отличить — не копируется");
    assert.ok(!readdirSync(root).some((n) => n.includes(".copy-")), "временной папки не осталось");
    assert.ok(existsSync(join(root, claudeProjectKey(from), "s1.jsonl")), "оригинал остаётся");
    assert.ok(!existsSync(join(root, `${claudeProjectKey(to)}x`)), "папка другого проекта не копируется");
    assert.deepEqual(copyClaudeTranscripts({ env: { USERPROFILE: home }, from, to }), [], "повтор ничего не затирает");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("до переноса: цель занята или код уже в Liver — отказ", () => {
  const home = mkdtempSync(join(tmpdir(), "liver-app-"));
  try {
    const env = { USERPROFILE: home };
    assert.deepEqual(planApp({ env, repo: join(home, "Работа", "agent-console") }).problems, []);
    assert.equal(planApp({ env, repo: join(home, "x") }).target, join(home, "Desktop", "Liver", "app"));
    assert.match(planApp({ env, repo: join(home, "Desktop", "Liver", "app") }).problems.join(), /уже в/);
    mkdirSync(join(home, "wt"), { recursive: true });
    writeFileSync(join(home, "wt", ".git"), "gitdir: x");
    assert.match(planApp({ env, repo: join(home, "wt") }).problems.join(), /worktree/);
    mkdirSync(join(home, "Desktop", "Liver", "app"), { recursive: true });
    assert.match(planApp({ env, repo: join(home, "x") }).problems.join(), /уже есть/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("программа Liver не закрылась — переезд не начинается, папка на месте", async () => {
  const { runApp } = await import("../install/move-app-to-liver.mjs");
  const home = mkdtempSync(join(tmpdir(), "liver-app-"));
  try {
    const repo = join(home, "agent-console");
    mkdirSync(repo);
    const asked = [];
    const closeApp = async ({ appDir }) => { asked.push(appDir); return { closed: [41], left: [41] }; };
    await assert.rejects(runApp({ env: { USERPROFILE: home }, repo, log: () => {}, closeApp }), /Liver не закрылась \(pid 41\)/);
    assert.deepEqual(asked, [join(repo, "desktop")], "закрывается программа из переносимой папки");
    assert.ok(existsSync(repo), "код не тронут");
  } finally { rmSync(home, { recursive: true, force: true }); }
});
