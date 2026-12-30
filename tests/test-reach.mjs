// Уровень доступа «весь компьютер» (guard.mjs: readReach/setReach, isolation.mjs): только
// кодом владельца, подделка файла не действует, каталог панели и токены закрыты всегда.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { beginEnrollment, confirmEnrollment, readReach, setReach } from "../console-core/guard.mjs";
import { claudeDenyRules, codexIsolationPlan } from "../console-core/isolation.mjs";
import { securityDir } from "../console-core/paths.mjs";
import { claudeDenyPath } from "../console-core/platform/paths.mjs";
import { base32Decode, totp } from "../console-core/totp.mjs";

const T0 = 1_900_000_000_000;
const CLI = fileURLToPath(new URL("../console-core/guard-cli.mjs", import.meta.url));

function world({ t0 = T0 } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "reach-")));
  const at = (...parts) => join(root, ...parts);
  const env = {
    AGENT_CONSOLE_HOME: at("home"), AGENT_CONSOLE_CLAUDE_CHANNELS: at("channels"), AGENT_CONSOLE_CODEX_CHANNELS: at("codex"),
    AGENT_CONSOLE_SECRETARY_HOME: at("secretary"), CODEX_HOME: at("codex-home"), USERPROFILE: root,
  };
  for (const dir of ["home", "channels", "codex", "secretary", "codex-home", "work/a", "work/b"]) mkdirSync(at(...dir.split("/")), { recursive: true });
  const config = {
    version: 1,
    projects: [{ id: "a", name: "A", workDir: at("work", "a") }, { id: "b", name: "B", workDir: at("work", "b"), isolated: true }],
    agents: [
      { id: "a-bot", engine: "claude", project: "a" }, { id: "a-two", engine: "claude", project: "a" },
      { id: "a-cx", engine: "codex", project: "a", sandbox: "workspace-write" }, { id: "b-bot", engine: "claude", project: "b" },
    ],
  };
  writeFileSync(at("home", "config.json"), JSON.stringify(config));
  const { secret } = beginEnrollment(env, { ownerUserId: "1001", now: t0 });
  const key = base32Decode(secret);
  confirmEnrollment(env, totp(key, t0 / 1000), t0);
  let clock = t0;
  const next = () => { clock += 30_000; return { code: totp(key, clock / 1000), now: clock }; };
  return { root, at, env, config, next, key, cleanup: () => removeTestDir(root) };
}
const closes = (deny, path) => deny.includes(`Read(${claudeDenyPath(path)}/**)`);

test("весь компьютер — только кодом: чужой проект открыт, каталог панели и токены закрыты", () => {
  const w = world();
  try {
    assert.equal(readReach("a-bot", w.env), "project");
    assert.ok(closes(claudeDenyRules(w.config, "a-bot", { env: w.env }).deny, w.at("work", "b")));
    const wrong = w.next();
    assert.throws(() => setReach(["a-bot"], "computer", "000000", { env: w.env, now: wrong.now }), /код/i);
    assert.equal(readReach("a-bot", w.env), "project", "неверный код ничего не записал");
    assert.throws(() => setReach(["a-bot"], "everything", "", { env: w.env }), /неизвестен/);
    const ok = w.next();
    setReach(["a-bot"], "computer", ok.code, { env: w.env, now: ok.now });
    assert.equal(readReach("a-bot", w.env), "computer");
    assert.equal(readReach("a-two", w.env), "project", "сосед по проекту не получил");
    const { deny } = claudeDenyRules(w.config, "a-bot", { env: w.env });
    assert.ok(!closes(deny, w.at("work", "b")), "чужой проект открыт");
    assert.ok(!closes(deny, w.at("channels", "b-bot")), "папка другого агента открыта");
    assert.ok(closes(deny, w.at("home")), "каталог панели (2FA, реестр) закрыт");
    assert.ok(deny.includes(`Read(${claudeDenyPath(w.at("channels"))}/*/.env)`), "токены ботов закрыты");
    assert.ok(deny.includes(`Edit(${claudeDenyPath(w.at("channels"))}/*/access.json)`), "списки доступа не правятся");
    assert.ok(!deny.includes(`Read(${claudeDenyPath(w.at("channels"))}/*/access.json)`), "списки доступа читаются");
    assert.ok(closes(claudeDenyRules(w.config, "b-bot", { env: w.env }).deny, w.at("work", "a")), "у других агентов всё как было");
    // Сузить можно без кода.
    setReach(["a-bot"], "project", "", { env: w.env, now: ok.now + 1 });
    assert.equal(readReach("a-bot", w.env), "project");
  } finally { w.cleanup(); }
});

test("«computer», вписанный в файл одобрений без подписи, не действует", () => {
  const w = world();
  try {
    const ok = w.next();
    setReach(["a-bot"], "computer", ok.code, { env: w.env, now: ok.now });
    const file = join(securityDir(w.env), "approved.json");
    const data = JSON.parse(readFileSync(file, "utf8"));
    const forged = { ...data.entries["reach:a-bot"], id: "b-bot" };
    data.entries["reach:b-bot"] = forged;
    data.entries["reach:a-two"] = { kind: "reach", id: "a-two", projection: { level: "computer" }, approvedAt: new Date(T0).toISOString(), how: "code", sig: "00" };
    writeFileSync(file, JSON.stringify(data));
    assert.equal(readReach("b-bot", w.env), "project", "чужая подпись под своё имя не переносится");
    assert.equal(readReach("a-two", w.env), "project", "без подписи — свой проект");
    assert.equal(readReach("a-bot", w.env), "computer");
  } finally { w.cleanup(); }
});

test("Codex: чужой проект открыт песочницей, каталоги агентов Claude с токенами — нет", () => {
  const w = world();
  try {
    const before = codexIsolationPlan(w.config, "a-cx", { env: w.env, platform: "linux" });
    assert.ok(before.readable.includes(w.at("work", "b")) || before.denied.includes(w.at("work", "b")) || before.needed);
    const ok = w.next();
    setReach(["a-cx"], "computer", ok.code, { env: w.env, now: ok.now });
    const after = codexIsolationPlan(w.config, "a-cx", { env: w.env, platform: "linux" });
    assert.ok(!after.readable.includes(w.at("work", "b")) && !after.denied.includes(w.at("work", "b")));
    assert.ok(after.writableRoots.includes(w.at("work", "b")), "открытое — и на запись, изолированный проект тоже");
    assert.ok(after.denied.includes(w.at("home")));
    assert.ok(after.denied.includes(w.at("channels", "b-bot")), "токен агента Claude лежит открытым текстом");
  } finally { w.cleanup(); }
});

test("команда reach: кодом — весь компьютер, без кода — обратно; неизвестный агент — отказ", () => {
  // Команда сверяет код по настоящим часам: 2FA включена «сейчас», код — следующего шага.
  const w = world({ t0: Date.now() });
  try {
    const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { windowsHide: true, env: { ...process.env, ...w.env }, encoding: "utf8" });
    const bad = run("reach", "нет-такого", "computer", "--code", "123456");
    assert.notEqual(bad.status, 0);
    const code = totp(w.key, (Date.now() + 30_000) / 1000);
    const ok = run("reach", "a-bot", "computer", "--code", code);
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    assert.match(ok.stdout, /a-bot: (доступ ко всему компьютеру одобрен|access to the whole computer approved)/);
    assert.equal(readReach("a-bot", w.env), "computer");
    const back = run("reach", "a-bot", "project");
    assert.equal(back.status, 0, back.stderr);
    assert.equal(readReach("a-bot", w.env), "project");
  } finally { w.cleanup(); }
});
