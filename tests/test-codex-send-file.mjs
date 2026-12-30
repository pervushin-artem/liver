// Откуда агент Codex отправляет файлы в Telegram (codex-bridge/agent-send-file.mjs): как у
// агентов Claude — своя папка outbox и папка проекта (с папкой данных). Раньше мост пускал
// только outbox, и обложки, сохранённые агентом в папку проекта, не уходили
// («путь вне разрешённого каталога отправки»).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { snapshotAgentFile } from "../codex-bridge/agent-send-file.mjs";

function world() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "codex-send-")));
  const at = (...parts) => join(root, ...parts);
  const stateDir = at("agents", "codex", "bot", "state");
  const dirs = {
    stateDir, outboxDir: join(stateDir, "outbox"), imagesDir: join(stateDir, "images"),
    projectDirs: [at("work"), at("data")], consoleHome: at("panel"),
  };
  for (const dir of [dirs.outboxDir, dirs.imagesDir, ...dirs.projectDirs, dirs.consoleHome, at("other")]) mkdirSync(dir, { recursive: true });
  const put = (path, text = "x") => { writeFileSync(path, text); return path; };
  return { root, at, dirs, put, done: () => removeTestDir(root) };
}

test("файл из папки проекта, папки данных и outbox уходит; чужая папка — нет", async () => {
  const w = world();
  try {
    for (const file of [w.put(w.at("work", "Обложка №72.png"), "png"), w.put(w.at("data", "r.txt")), w.put(join(w.dirs.outboxDir, "o.txt"))]) {
      const snap = await snapshotAgentFile(file, w.dirs);
      assert.equal(snap.canonicalPath, file);
    }
    const rel = await snapshotAgentFile("o.txt", w.dirs);
    assert.equal(rel.canonicalPath, join(w.dirs.outboxDir, "o.txt"), "относительный путь — от outbox");
    await assert.rejects(snapshotAgentFile(w.put(w.at("other", "f.txt")), w.dirs), /вне разрешённого каталога/);
  } finally { w.done(); }
});

test("без папки проекта (агент не из реестра) — только outbox, как раньше", async () => {
  const w = world();
  try {
    const dirs = { ...w.dirs, projectDirs: [undefined, ""] };
    await assert.rejects(snapshotAgentFile(w.put(w.at("work", "a.png")), dirs), /вне разрешённого каталога/);
    assert.ok(await snapshotAgentFile(w.put(join(w.dirs.outboxDir, "a.png")), dirs));
  } finally { w.done(); }
});

test("служебные каталоги агента и панели внутри папки проекта закрыты, секреты из проекта — тоже", async () => {
  const w = world();
  try {
    // Папка проекта охватывает всё: и state агента, и каталог панели.
    const dirs = { ...w.dirs, projectDirs: [w.root] };
    await assert.rejects(snapshotAgentFile(w.put(join(w.dirs.stateDir, "state.json")), dirs), /служебного каталога/);
    await assert.rejects(snapshotAgentFile(w.put(w.at("panel", "config.json")), dirs), /служебного каталога/);
    assert.ok(await snapshotAgentFile(w.put(join(w.dirs.imagesDir, "i.png")), dirs), "свои картинки моста — можно");
    await assert.rejects(snapshotAgentFile(w.put(w.at("work", ".env")), dirs), /секрет/);
    mkdirSync(w.at("work", ".ssh"));
    await assert.rejects(snapshotAgentFile(w.put(w.at("work", ".ssh", "config")), dirs), /секрет/);
    assert.ok(await snapshotAgentFile(w.put(join(w.dirs.outboxDir, ".env")), dirs), "секрет, сознательно положенный в outbox, уходит");
  } finally { w.done(); }
});
