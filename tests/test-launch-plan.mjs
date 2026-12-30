// План запуска для лаунчеров (console-core/launch-plan.mjs): настоящий запуск скрипта.
// Лаунчеры целиком проверяют Test-AgentConfig.ps1 и Test-CodexAgents.ps1 (-DryRun).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { codexIsolationPlan } from "../console-core/isolation.mjs";
import { claudeDenyPath } from "../console-core/platform/paths.mjs";

const CLI = fileURLToPath(new URL("../console-core/launch-plan.mjs", import.meta.url));

function withHome(run) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "план ")));
  const env = {
    ...process.env, AGENT_CONSOLE_HOME: join(root, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(root, "channels"),
    AGENT_CONSOLE_CODEX_CHANNELS: join(root, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(root, "secretary"), CODEX_HOME: join(root, "codex-home"),
  };
  for (const dir of ["home", "a", "real-b", "channels", "codex-home"]) mkdirSync(join(root, dir));
  symlinkSync(join(root, "real-b"), join(root, "b"), "junction");
  writeFileSync(join(root, "codex-home", "config.toml"), "[windows]\nsandbox = \"elevated\"\n");
  const config = {
    version: 1,
    projects: [{ id: "a", name: "А", workDir: join(root, "a"), dataDir: join(root, "данные") }, { id: "b", name: "Б", workDir: join(root, "b"), isolated: true }],
    agents: [
      { id: "a-bot", engine: "claude", project: "a" }, { id: "b-bot", engine: "claude", project: "b" },
      { id: "a-cx", engine: "codex", project: "a", sandbox: "workspace-write" },
    ],
  };
  const file = join(env.AGENT_CONSOLE_HOME, "config.json");
  writeFileSync(file, JSON.stringify(config));
  const call = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", windowsHide: true });
    assert.match(r.stdout, /^[\x20-\x7e]+\n$/, "одна строка ASCII");
    return { code: r.status, out: JSON.parse(r.stdout) };
  };
  try { return run({ root, env, config, file, call }); } finally { removeTestDir(root); }
}

test("Claude: запреты и на ссылку чужого проекта, и на настоящую папку", () => withHome(({ root, call }) => {
  const { code, out } = call("isolation", "--agent", "a-bot");
  assert.deepEqual([code, out.ok, out.engine], [0, true, "claude"]);
  for (const dir of ["b", "real-b", "home"]) for (const tool of ["Read", "Edit"]) {
    assert.ok(out.deny.includes(`${tool}(${claudeDenyPath(join(root, dir))}/**)`), `${tool} ${dir}`);
  }
}));

test("Codex: права готовой строкой, кириллица цела", () => withHome(({ root, call }) => {
  const { code, out } = call("isolation", "--agent", "a-cx");
  assert.deepEqual([code, out.engine, out.problems], [0, "codex", []]);
  assert.deepEqual(JSON.parse(out.permissionsJson), out.profile);
  assert.deepEqual(JSON.parse(out.writableRootsJson), [join(root, "данные")]);
}));

test("Codex: настоящий путь ссылки в none не попадает — запрет Windows отрезал бы чужие песочницы", () => withHome(({ root, env, config }) => {
  // Агент чужого проекта подменил свой каталог состояния ссылкой на папку другого проекта.
  symlinkSync(join(root, "real-b"), join(root, "channels", "b-bot"), "junction");
  const plan = codexIsolationPlan(config, "a-cx", { env });
  assert.ok(plan.denied.includes(join(root, "channels", "b-bot")));
  assert.ok(![...plan.denied, ...plan.profile.filesystem.map(([path]) => path)].includes(join(root, "real-b")));
}));

test("сбой — код 1 и причина, а не пустой план", () => withHome(({ file, call }) => {
  for (const args of [[], ["isolation"], ["isolation", "--agent", "нет"], ["isolation", "--agent", "a-bot", "лишнее"], ["other", "--agent", "a-bot"]]) {
    const { code, out } = call(...args);
    assert.deepEqual([code, out.ok], [1, false], args.join(" "));
    assert.ok(out.error && !("deny" in out));
  }
  writeFileSync(file, "{broken");
  assert.equal(call("isolation", "--agent", "a-bot").code, 1);
  rmSync(file);
  assert.equal(call("isolation", "--agent", "a-bot").code, 1);
}));

test("лаунчеры берут изоляцию только из плана и без него не запускают агента", () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const claude = read("agents/claude/launch.ps1");
  assert.doesNotMatch(claude + read("agents/codex/launch.ps1"), /Get-ProjectIsolationRules|= Get-CodexIsolationPlan/);
  // Движок плана — движок агента (codex или local, оба под мостом Codex).
  assert.match(read("agents/codex/launch.ps1"), /\$plan = Get-AgentIsolationLaunchPlan \$AgentId \(\[string\]\(Get-EngineInfo \$agent\.Engine\)\.id\)/);
  assert.doesNotMatch(claude, /запускаю без них/);
});
