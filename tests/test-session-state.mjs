// Модель и сессия агента Claude (console-core/session-state.mjs): разговор не теряется ни при
// перезапуске, ни при смене режима чатов, ни после пробного запуска, ни при сбое чтения.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CLAUDE_LEGACY_MODELS } from "../console-core/claude-models.mjs";
import { CLAUDE_MODELS, DEFAULT_CLAUDE_MODEL } from "../console-core/config.mjs";
import { chooseClaudeModel, resolveClaudeSession, switchSessionMode } from "../console-core/session-state.mjs";

const ID = "11111111-2222-3333-4444-555555555555";

function withState(run) {
  const root = mkdtempSync(join(tmpdir(), "session-state-"));
  const dir = join(root, "state");
  const projectsRoot = join(root, "projects");
  for (const d of [dir, join(projectsRoot, "C--work")]) mkdirSync(d, { recursive: true });
  const file = (name) => join(dir, name);
  const put = (name, text) => writeFileSync(file(name), text);
  const get = (name) => (existsSync(file(name)) ? readFileSync(file(name), "utf8") : null);
  const talk = (id) => writeFileSync(join(projectsRoot, "C--work", `${id}.jsonl`), "{}\n");
  try { return run({ dir, projectsRoot, file, put, get, talk }); } finally { removeTestDir(root); }
}

test("разговор на месте — продолжается; метка BOM и перевод строки не мешают", () => withState(({ dir, projectsRoot, put, get, talk }) => {
  talk(ID);
  for (const text of [ID, `﻿${ID}\r\n`]) {
    put("session.id", text);
    assert.deepEqual(resolveClaudeSession(dir, { projectsRoot }), { sessionId: ID, resume: true, args: ["--resume", ID] });
    assert.equal(get("session.id"), text, "файл не переписан");
  }
}));

test("нет разговора или id испорчен — новая сессия, id сохранён", () => withState(({ dir, projectsRoot, put, get }) => {
  for (const text of [null, ID, "-".repeat(36), "../../x", ""]) {
    if (text === null) rmSync(join(dir, "session.id"), { force: true }); else put("session.id", text);
    const session = resolveClaudeSession(dir, { projectsRoot });
    assert.equal(session.resume, false);
    assert.notEqual(session.sessionId, ID);
    assert.deepEqual(session.args, ["--session-id", session.sessionId]);
    assert.equal(get("session.id"), session.sessionId);
  }
  assert.equal(resolveClaudeSession(dir, { projectsRoot: join(dir, "нет") }).resume, false);
}));

test("не прочиталось — ошибка, а не новая сессия поверх прежней", () => withState(({ dir, projectsRoot, file, put, get }) => {
  mkdirSync(file("session.id"));
  assert.throws(() => resolveClaudeSession(dir, { projectsRoot }));
  rmSync(file("session.id"), { recursive: true });
  put("session.id", ID);
  put("not-a-dir", "");
  assert.throws(() => resolveClaudeSession(dir, { projectsRoot: file("not-a-dir") }));
  assert.equal(get("session.id"), ID, "прежний id цел");
}));

test("пробный запуск ничего не пишет и не переносит", () => withState(({ dir, projectsRoot, put }) => {
  resolveClaudeSession(dir, { projectsRoot, dryRun: true });
  chooseClaudeModel(dir, DEFAULT_CLAUDE_MODEL, { dryRun: true });
  assert.deepEqual(readdirSync(dir), []);
  put("session.id", ID);
  resolveClaudeSession(dir, { projectsRoot, dryRun: true });
  assert.equal(switchSessionMode(dir, true, { dryRun: true }), "parked");
  assert.deepEqual(readdirSync(dir), ["session.id"]);
  assert.equal(readFileSync(join(dir, "session.id"), "utf8"), ID);
}));

test("смена режима чатов и обратно возвращает тот же разговор", () => withState(({ dir, projectsRoot, put, get, talk }) => {
  talk(ID);
  put("session.id", ID);
  assert.equal(switchSessionMode(dir, true), "parked");
  assert.deepEqual([get("session.id"), get("session.shared.id")], [null, ID]);
  assert.equal(switchSessionMode(dir, true), "unchanged");
  assert.equal(switchSessionMode(dir, false), "restored");
  assert.equal(get("session.shared.id"), null);
  assert.equal(resolveClaudeSession(dir, { projectsRoot }).sessionId, ID);
  // Обе на месте: действующая важнее отложенной.
  put("session.shared.id", "22222222-2222-3333-4444-555555555555");
  assert.equal(switchSessionMode(dir, false), "unchanged");
  assert.equal(get("session.id"), ID);
}));

test("модель — из реестра, model.txt — запас; незнакомая не берётся", () => withState(({ dir, put, get }) => {
  const other = CLAUDE_MODELS.find((m) => m.id !== DEFAULT_CLAUDE_MODEL).id;
  put("model.txt", other);
  assert.equal(chooseClaudeModel(dir, DEFAULT_CLAUDE_MODEL), DEFAULT_CLAUDE_MODEL, "смена модели в реестре действует");
  assert.equal(get("model.txt"), DEFAULT_CLAUDE_MODEL);
  put("model.txt", `${other}\r\n`);
  assert.equal(chooseClaudeModel(dir, ""), other);
  assert.equal(chooseClaudeModel(dir, ` ${other.toUpperCase()} `), other);
  put("model.txt", "чужая");
  assert.equal(chooseClaudeModel(dir, "тоже чужая"), DEFAULT_CLAUDE_MODEL);
}));

test("прошлая модель остаётся у агента: ни реестр, ни model.txt не переводятся на новую", () => withState(({ dir, put, get }) => {
  const legacy = CLAUDE_LEGACY_MODELS[0].id;
  put("model.txt", legacy);
  assert.equal(chooseClaudeModel(dir, legacy), legacy, "модель из реестра");
  assert.equal(get("model.txt"), legacy, "model.txt не переписан");
  assert.equal(chooseClaudeModel(dir, ""), legacy, "запас из model.txt");
}));
