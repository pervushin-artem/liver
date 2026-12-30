// Общее правило исходящих файлов агента (console-core/agent-outbound-file.mjs) — одно у роутера
// чатов Claude и моста Codex: свои папки, прочие корни, служебные каталоги, секреты по правилу.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SECRETS, isSecretPath, snapshotAgentFile } from "../console-core/agent-outbound-file.mjs";

function world() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-outbound-")));
  const at = (...parts) => join(root, ...parts);
  const state = at("work", "agent-state");
  for (const dir of [join(state, "outbox"), at("work"), at("panel"), at("other")]) mkdirSync(dir, { recursive: true });
  const put = (path, text = "x") => { writeFileSync(path, text); return path; };
  const rules = (secrets) => ({ own: [{ base: at("work"), path: join(state, "outbox") }], roots: [at("work")], forbidden: [state, at("panel")], secrets });
  return { at, state, put, rules, done: () => removeTestDir(root) };
}

test("свои папки и корни пускают, служебный каталог внутри корня и чужое — нет", async () => {
  const w = world();
  try {
    const own = w.put(join(w.state, "outbox", "o.txt"));
    assert.equal((await snapshotAgentFile(own, w.rules(SECRETS.outsideOwn))).canonicalPath, own);
    assert.equal((await snapshotAgentFile(w.put(w.at("work", "r.txt")), w.rules(SECRETS.outsideOwn))).bytes.toString(), "x");
    await assert.rejects(snapshotAgentFile(w.put(join(w.state, "state.json")), w.rules(SECRETS.outsideOwn)), /служебного каталога/);
    await assert.rejects(snapshotAgentFile(w.put(w.at("other", "f.txt")), w.rules(SECRETS.outsideOwn)), /вне разрешённого каталога/);
    // Негатив-контроль: без запрета служебный каталог внутри корня ушёл бы.
    assert.ok(await snapshotAgentFile(join(w.state, "state.json"), { ...w.rules(SECRETS.outsideOwn), forbidden: [] }));
  } finally { w.done(); }
});

test("секреты: вне своих папок, везде или нигде — по правилу вызывающего", async () => {
  const w = world();
  try {
    const inProject = w.put(w.at("work", ".env"));
    const inOwn = w.put(join(w.state, "outbox", ".env"));
    await assert.rejects(snapshotAgentFile(inProject, w.rules(SECRETS.outsideOwn)), /похож на секрет.*outbox/);
    assert.ok(await snapshotAgentFile(inOwn, w.rules(SECRETS.outsideOwn)), "мост Codex: сознательно положенное в outbox уходит");
    await assert.rejects(snapshotAgentFile(inOwn, w.rules(SECRETS.everywhere)), /похож на секрет.*в этом чате/, "ограниченный чат Claude — и из своих папок");
    assert.ok(await snapshotAgentFile(inProject, w.rules(SECRETS.off)), "личка владельца");
    await assert.rejects(snapshotAgentFile(inProject, w.rules("никак")), /неизвестное правило/);
    assert.ok(isSecretPath("C:\\x\\.ssh\\config") && isSecretPath("/x/id_ed25519") && !isSecretPath("/x/readme.md"));
  } finally { w.done(); }
});

test("относительный путь — от relativeTo, без него — отказ снимка", async () => {
  const w = world();
  try {
    w.put(join(w.state, "outbox", "rel.txt"));
    const snap = await snapshotAgentFile("rel.txt", { ...w.rules(SECRETS.outsideOwn), relativeTo: join(w.state, "outbox") });
    assert.equal(snap.canonicalPath, join(w.state, "outbox", "rel.txt"));
    await assert.rejects(snapshotAgentFile("rel.txt", w.rules(SECRETS.outsideOwn)), /абсолютным/);
  } finally { w.done(); }
});
