// Память о том, что лежащего агента можно запускать (console-core/service/start-barriers.mjs): дорогая сверка
// доступа и изоляции повторяется, только когда изменились файлы, от которых она зависит.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { createStartBarriers } from "../console-core/service/start-barriers.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

function withWorld(fn) {
  const root = mkdtempSync(join(tmpdir(), "ac-barriers-"));
  const env = { USERPROFILE: root, HOME: root, AGENT_CONSOLE_HOME: join(root, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(root, "claude"), AGENT_CONSOLE_CODEX_CHANNELS: join(root, "codex") };
  const w = {
    root, env, clock: Date.now(), asked: 0, blocked: false,
    /** Записать файл; written — сколько минут назад (0 — только что). */
    put(path, text, written = 60) {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
      const at = (w.clock - written * 60_000) / 1000;
      utimesSync(file, at, at);
    },
  };
  const check = () => { w.asked++; return w.blocked; };
  const barriers = createStartBarriers({ env, clock: () => w.clock, accessCheck: check, isolationCheck: check, stat: (...args) => { if (w.denied) throw Object.assign(new Error("нельзя"), { code: w.denied }); return statSync(...args); } });
  /** Три прохода подряд → [ответы, сколько раз сверяли]. */
  w.passes = (kind, agent) => {
    w.asked = 0;
    return [[0, 1, 2].map(() => { w.clock += 4000; return barriers[kind](agent); }), w.asked];
  };
  try { fn(w); } finally { removeTestDir(root); }
}
const CX = { key: "codex:cx", kind: "codex", name: "cx", checks: [{ kind: "codex-registry", id: "cx" }] };
const CHATS = { key: "claude:a", kind: "claude", name: "a", checks: [{ kind: "claude", id: "a" }, { kind: "claude-chats", id: "a" }] };
const FREE = [false, false, false];

test("доступ: сверяется один раз, снова — когда сменился список агента, его чаты или одобрения", () => withWorld((w) => {
  w.put("claude/a/access.json", "{}");
  assert.deepEqual(w.passes("access", CHATS), [FREE, 1]);
  assert.deepEqual(w.passes("access", CHATS), [FREE, 0]);
  w.put("claude/a/access.json", "{ }", 50);
  assert.deepEqual(w.passes("access", CHATS), [FREE, 1], "список доступа");
  w.put("home/agents/a/chats.json", "{}", 50);
  assert.deepEqual(w.passes("access", CHATS), [FREE, 1], "полномочия чатов");
  for (const name of ["approved.json", "totp.json", "guard.key"]) {
    w.put(`home/security/${name}`, "{}", 50);
    assert.deepEqual(w.passes("access", CHATS), [FREE, 1], name);
  }
  rmSync(join(w.root, "home", "security", "approved.json"));
  assert.deepEqual(w.passes("access", CHATS), [FREE, 1], "одобрения удалили");
}));

test("«можно» живёт не дольше минуты — и о доступе, и об изоляции", () => withWorld((w) => {
  for (const kind of ["access", "isolation"]) {
    assert.deepEqual(w.passes(kind, CX), [FREE, 1], kind);
    w.clock += 30_000;
    assert.deepEqual(w.passes(kind, CX), [FREE, 0], `${kind}: минута не вышла`);
    w.clock += 60_000;
    assert.deepEqual(w.passes(kind, CX), [FREE, 1], `${kind}: вышла`);
  }
}));

test("к файлу не пускают: сверяют каждый раз и отвечают, а не падают", () => withWorld((w) => {
  for (const kind of ["access", "isolation"]) {
    assert.deepEqual(w.passes(kind, CX), [FREE, 1]);
    for (w.denied of ["EACCES", "EPERM"]) assert.deepEqual(w.passes(kind, CX), [FREE, 3], `${kind} ${w.denied}`);
    w.blocked = true;
    assert.deepEqual(w.passes(kind, CX), [[true, true, true], 3], "ответ — самой сверки");
    Object.assign(w, { denied: null, blocked: false });
    assert.deepEqual(w.passes(kind, CX), [FREE, 1], "прежнему «можно» больше не верят");
  }
  const bad = { ...CX, key: "codex:..", checks: [{ kind: "codex-registry", id: ".." }] };
  assert.deepEqual(w.passes("access", bad), [FREE, 3], "негодный id: решает сверка");
}));

test("изоляция: только у агентов под мостом Codex; снова — когда сменился реестр, песочница Codex или уровень доступа", () => withWorld((w) => {
  w.put("home/config.json", "{}");
  assert.deepEqual(w.passes("isolation", CHATS), [FREE, 0]);
  assert.deepEqual(w.passes("isolation", CX), [FREE, 1]);
  for (const path of ["home/config.json", ".codex/config.toml", "home/security/approved.json"]) {
    w.put(path, "{ }", 50);
    assert.deepEqual(w.passes("isolation", CX), [FREE, 1], path);
  }
}));

test("«нельзя» не помнится, и только что записанному файлу не верят", () => withWorld((w) => {
  w.blocked = true;
  assert.deepEqual(w.passes("access", CX), [[true, true, true], 3]);
  w.blocked = false;
  w.put("codex/cx/access.json", "{}", -0.105); // на шесть секунд вперёд: два прохода он «только что записан»
  assert.deepEqual(w.passes("access", CX), [FREE, 3]);
  assert.deepEqual(w.passes("access", CX), [FREE, 0]);
}));
