// Место на диске (console-core/disk-usage.mjs): выдуманное дерево во временной папке.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { diskUsage, treeSize } from "../console-core/disk-usage.mjs";

const S = (n) => `${String(n).repeat(8)}-0000-0000-0000-000000000000`;

test("записи разговоров — своему агенту, чужие — в «прочее»; ссылки не считаются", async () => {
  const root = mkdtempSync(join(tmpdir(), "disk-usage-"));
  const at = (...parts) => join(root, ...parts);
  const put = (bytes, ...parts) => { mkdirSync(join(at(...parts), ".."), { recursive: true }); writeFileSync(at(...parts), "x".repeat(bytes)); };
  try {
    const env = { USERPROFILE: root, AGENT_CONSOLE_HOME: at("console"), AGENT_CONSOLE_CLAUDE_CHANNELS: at("claude-ch"), AGENT_CONSOLE_CODEX_CHANNELS: at("codex-ch"), AGENT_CONSOLE_SECRETARY_HOME: at("sec") };
    put(10, "console", "x.txt");
    writeFileSync(at("console", "config.json"), JSON.stringify({ version: 1, projects: [{ id: "p", workDir: root }],
      agents: [{ id: "cl", engine: "claude", project: "p", purpose: "Почта" }, { id: "cx", engine: "codex", project: "p" }] }));
    // Агент Claude: общая (отложенная) сессия и сессия чата.
    put(5, "claude-ch", "cl", ".env");
    writeFileSync(at("claude-ch", "cl", "session.shared.id"), S(1));
    put(0, "claude-ch", "cl", "chats", "dm-1", "queue", "keep");
    writeFileSync(at("claude-ch", "cl", "chats", "dm-1", "session.id"), S(2));
    put(1000, ".claude", "projects", "C--w", `${S(1)}.jsonl`);
    put(300, ".claude", "projects", "C--w", S(1), "subagents", "a.jsonl");
    put(200, ".claude", "projects", "C--w", `${S(2)}.jsonl`);
    put(7000, ".claude", "projects", "C--other", `${S(9)}.jsonl`); // ничей
    // Агент Codex: нынешний и прежний поток.
    put(0, "codex-ch", "cx", "state", "keep");
    writeFileSync(at("codex-ch", "cx", "state", "state.json"), JSON.stringify({ threadId: S(3), previousThreadId: S(4) }));
    put(400, ".codex", "sessions", "2026", "11", "30", `rollout-2026-11-30T10-00-00-${S(3)}.jsonl`);
    put(50, ".codex", "sessions", "2026", "11", "01", `rollout-2026-11-01T10-00-00-${S(4)}.jsonl`);
    put(900, ".codex", "sessions", "2026", "10", "01", `rollout-2026-10-01T10-00-00-${S(8)}.jsonl`);
    symlinkSync(at(".claude"), at("console", "link"), "junction");

    const usage = await diskUsage({ env, now: () => 0 });
    const by = Object.fromEntries(usage.agents.map((a) => [a.name, a]));
    assert.equal(by.cl.transcriptBytes, 1500, "общая сессия с подагентами и сессия чата");
    assert.equal(by.cl.purpose, "Почта");
    assert.equal(by.cx.transcriptBytes, 450, "нынешний и прежний поток");
    assert.deepEqual([usage.otherClaude, usage.otherCodex], [7000, 900]);
    const roots = Object.fromEntries(usage.roots.map((r) => [r.id, r.bytes]));
    assert.equal(roots["claude-transcripts"], 8500);
    assert.ok(roots.console < 1000, "ссылка в папке панели не утащила за собой записи");
    assert.equal(roots.secretary, 0, "нет папки — ноль, а не ошибка");
    assert.deepEqual(usage.agents.map((a) => a.name), ["cl", "cx"], "самые тяжёлые — первыми");
    assert.deepEqual(await treeSize(at("нет такой")), { bytes: 0, files: 0, skipped: 1 });
  } finally { removeTestDir(root); }
});
