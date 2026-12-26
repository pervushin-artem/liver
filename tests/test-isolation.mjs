// Изоляция проектов на Node (console-core/isolation.mjs) на каждой системе. Совпадение с
// PowerShell на Windows сверяют Test-AgentConfig.ps1 и Test-CodexAgents.ps1.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { codexTokenPath } from "../console-core/codex-token.mjs";
import { claudeDenyRules, claudeProjectKey, codexClaudeDir, codexIsolationPlan, engineSecretPaths, isolationParts, pathOwnerProject } from "../console-core/isolation.mjs";
import { claudeDenyPath, isPathWithin, pathKey } from "../console-core/platform/paths.mjs";

function withWorld(run) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "isolation-")));
  const at = (...parts) => join(root, ...parts);
  const env = {
    AGENT_CONSOLE_HOME: at("home"), AGENT_CONSOLE_CLAUDE_CHANNELS: at("channels"), AGENT_CONSOLE_CODEX_CHANNELS: at("codex"),
    AGENT_CONSOLE_SECRETARY_HOME: at("secretary"), CODEX_HOME: at("codex-home"), USERPROFILE: at("profile"), HOME: at("profile"),
  };
  for (const dir of ["home", "channels", "codex", "secretary", "codex-home", "work/a", "work/b", "data/b"]) mkdirSync(at(...dir.split("/")), { recursive: true });
  const config = {
    projects: [{ id: "a", workDir: at("work", "a") }, { id: "b", workDir: at("work", "b"), dataDir: at("data", "b"), isolated: true }],
    agents: [
      { id: "a-bot", engine: "claude", project: "a" }, { id: "a-two", engine: "claude", project: "a" },
      { id: "a-cx", engine: "codex", project: "a", sandbox: "workspace-write" },
      { id: "b-bot", engine: "claude", project: "b" }, { id: "b-cx", engine: "codex", project: "b", sandbox: "workspace-write" },
    ],
  };
  const put = (name, text) => { mkdirSync(join(at(...name.split("/")), ".."), { recursive: true }); writeFileSync(at(...name.split("/")), text); };
  // Windows: junction не требует прав; на Linux и macOS тип не важен.
  const link = (target, path) => symlinkSync(target, path, "junction");
  try { return run({ root, at, env, config, put, link }); } finally { rmSync(root, { recursive: true, force: true }); }
}
const closes = (deny, path) => ["Read", "Edit"].every((tool) => deny.includes(`${tool}(${claudeDenyPath(path)}/**)`));

test("вложенность: регистр важен только на Linux, похожее имя — не вложенная папка", () => {
  for (const platform of ["linux", "darwin"]) {
    assert.ok(isPathWithin("/a/b/c", "/a/b", platform));
    assert.ok(isPathWithin("/a/b", "/a/b/", platform));
    assert.ok(isPathWithin("/a", "/", platform));
    assert.ok(!isPathWithin("/a/bc", "/a/b", platform));
    assert.ok(!isPathWithin("/a/b/../c", "/a/b", platform));
  }
  assert.equal(isPathWithin("/A/b", "/a", "linux"), false);
  assert.equal(isPathWithin("/A/b", "/a", "darwin"), true);
  assert.equal(isPathWithin("C:\\A\\b", "c:\\a", "win32"), true);
  assert.equal(isPathWithin("D:\\a", "C:\\", "win32"), false);
  assert.notEqual(pathKey("/A", "linux"), pathKey("/a", "linux"));
  assert.equal(pathKey("C:\\A\\", "win32"), pathKey("c:\\a", "win32"));
});

test("запреты — ровным множеством: чужое закрыто, своё и соседи по проекту открыты", () => withWorld(({ at, env, config, put }) => {
  put("codex/old-a/agent.json", JSON.stringify({ workspace: at("work", "a", "sub") }));
  put("codex/old-none/agent.json", JSON.stringify({ workspace: at("elsewhere") }));
  put("codex/old-broken/agent.json", "{broken");
  put("secretary/sec/secretary.json", JSON.stringify({ knowledgeDir: at("work", "b") }));
  const { deny, skipped } = claudeDenyRules(config, "a-bot", { env });
  const expected = [];
  // Ничьи каталоги (old-none, old-broken) закрыты, только когда изолирован свой проект — ниже.
  for (const path of [at("home"), at("work", "b"), at("data", "b"), at("channels", "b-bot"), at("codex", "b-cx"), at("secretary", "sec")]) {
    expected.push(`Read(${claudeDenyPath(path)}/**)`, `Edit(${claudeDenyPath(path)}/**)`);
  }
  // Токены и файлы секретарей закрыты целиком; списки доступа агент читает, но не правит.
  for (const [dir, leaf, read] of [["channels", ".env", true], ["channels", "access.json", false], ["codex", "agent.json", false], ["codex", "access.json", false], ["secretary", "secretary.json", true]]) {
    if (read) expected.push(`Read(${claudeDenyPath(at(dir))}/*/${leaf})`);
    expected.push(`Edit(${claudeDenyPath(at(dir))}/*/${leaf})`);
  }
  // Разговоры агентов чужих проектов в ~/.claude/projects — сама папка и подпапки проекта.
  for (const path of [at("work", "b"), at("data", "b")]) {
    const dir = claudeDenyPath(join(at("profile"), ".claude", "projects", claudeProjectKey(path)));
    for (const pattern of [`${dir}/**`, `${dir}-*/**`]) expected.push(`Read(${pattern})`, `Edit(${pattern})`);
  }
  // Вход и история движков — всем.
  const engine = engineSecretPaths(env);
  assert.ok(engine.files.includes(join(at("profile"), ".claude", ".credentials.json")));
  assert.ok(engine.files.includes(join(at("codex-home"), "auth.json")));
  for (const file of engine.files) expected.push(`Read(${claudeDenyPath(file)})`, `Edit(${claudeDenyPath(file)})`);
  for (const dir of engine.dirs) expected.push(`Read(${claudeDenyPath(dir)}/**)`, `Edit(${claudeDenyPath(dir)}/**)`);
  assert.deepEqual([...deny].sort(), expected.sort());
  assert.deepEqual(skipped, []);
  for (const rule of deny) assert.match(rule, /^(Read|Edit)\(\/\//, "абсолютный путь — с двух слэшей на любой системе");
  assert.throws(() => claudeDenyRules(config, "нет", { env }), /нет агента/);
  // Изолированный проект закрыт и сам: его агенту чужие проекты, их агенты и ничьи каталоги.
  const inside = claudeDenyRules(config, "b-bot", { env }).deny;
  for (const path of [at("work", "a"), at("channels", "a-bot"), at("channels", "a-two"), at("codex", "a-cx"), at("codex", "old-a"), at("codex", "old-none"), at("codex", "old-broken")]) {
    assert.ok(closes(inside, path), path);
  }
}));

test("по умолчанию проекты открыты друг другу; закрыто только то, что закрыто всегда", () => withWorld(({ at, env, config, put }) => {
  put("codex/old-none/agent.json", JSON.stringify({ workspace: at("elsewhere") }));
  put("secretary/sec/secretary.json", JSON.stringify({ knowledgeDir: at("work", "b") }));
  const open = { ...config, projects: config.projects.map(({ isolated, ...p }) => p) };
  const solo = claudeDenyRules({ projects: [open.projects[0]], agents: [open.agents[0]] }, "a-bot", { env }).deny;
  for (const id of ["a-bot", "b-bot"]) {
    const parts = isolationParts(open, id, { env });
    assert.deepEqual(parts.foreign, [{ path: at("home"), kind: "console" }], id);
    assert.equal(parts.isolated, false);
    assert.deepEqual(parts.open.map((p) => p.id), [id === "a-bot" ? "b" : "a"]);
  }
  // Запреты Claude — те же, что при одном проекте: каталог панели, токены и списки
  // доступа, вход движков; плюс каталог секретаря (сессия личного аккаунта).
  const { deny } = claudeDenyRules(open, "a-bot", { env });
  assert.deepEqual([...deny].sort(), [...new Set([...solo, ...["Read", "Edit"].map((tool) => `${tool}(${claudeDenyPath(at("secretary", "sec"))}/**)`)])].sort());
  assert.ok(!closes(deny, at("work", "b")) && !closes(deny, at("channels", "b-bot")));
  assert.ok(deny.includes(`Read(${claudeDenyPath(at("channels"))}/*/.env)`), "токены ботов закрыты всегда");
  // Codex пишет в открытый проект, как в свой; служебные папки там — только чтение.
  for (const platform of ["linux", "darwin"]) {
    const plan = codexIsolationPlan(open, "a-cx", { env, platform });
    const modes = Object.fromEntries(plan.profile.filesystem);
    for (const dir of [at("work", "b"), at("data", "b")]) {
      assert.equal(modes[dir], "write", dir);
      for (const name of [".git", ".claude", ".codex", ".agents"]) assert.equal(modes[join(dir, name)], "read");
    }
    assert.deepEqual(plan.writableRoots, [at("work", "b"), at("data", "b")], "и без профиля");
    assert.deepEqual([plan.needed, plan.problems, plan.readable], [false, [], []]);
    assert.equal(modes[at("home")], "none");
    assert.equal(modes[at("channels", "b-bot")], "none", "токен агента Claude — открытым текстом");
  }
  // Изолировать можно с любой стороны: результат один.
  for (const isolatedId of ["a", "b"]) {
    const world = { ...open, projects: open.projects.map((p) => (p.id === isolatedId ? { ...p, isolated: true } : p)) };
    assert.ok(closes(claudeDenyRules(world, "a-bot", { env }).deny, at("work", "b")), isolatedId);
    assert.ok(closes(claudeDenyRules(world, "b-bot", { env }).deny, at("work", "a")), isolatedId);
    const plan = codexIsolationPlan(world, "a-cx", { env, platform: "linux" });
    assert.deepEqual(plan.writableRoots, [], isolatedId);
    assert.ok(!plan.profile.filesystem.some(([path, mode]) => mode === "write" && isPathWithin(at("work", "b"), path)));
    assert.equal(plan.needed, true);
  }
}));

test("Codex: закрытый проект внутри открытого остаётся только для чтения", () => withWorld(({ at, env, config }) => {
  const world = {
    projects: [{ id: "a", workDir: at("work", "a") }, { id: "o", workDir: at("work", "o") }, { id: "t", workDir: at("work", "o", "test"), isolated: true }],
    agents: [config.agents[2], { id: "t-cx", engine: "codex", project: "t" }],
  };
  const modes = Object.fromEntries(codexIsolationPlan(world, "a-cx", { env, platform: "linux" }).profile.filesystem);
  assert.equal(modes[at("work", "o")], "write");
  assert.equal(modes[at("work", "o", "test")], "read");
}));

test("один проект: закрыты каталог консоли и списки доступа; чужая папка вокруг своей — пропущена", () => withWorld(({ at, env, config }) => {
  const solo = { projects: [config.projects[0]], agents: [config.agents[0]] };
  assert.deepEqual(isolationParts(solo, "a-bot", { env }).foreign, [{ path: at("home"), kind: "console" }]);
  const nested = { projects: [{ id: "outer", workDir: at("work"), isolated: true }, { id: "a", workDir: at("work", "a") }], agents: [config.agents[0]] };
  assert.deepEqual(isolationParts(nested, "a-bot", { env }).skipped, [at("work")]);
  assert.equal(pathOwnerProject(nested, at("work", "a", "x")), "a", "самый глубокий проект");
  assert.equal(pathOwnerProject(nested, at("work", "x")), "outer");
  assert.equal(pathOwnerProject(nested, at("other")), "");
}));

test("папка проекта внутри каталога панели — отказ, а не открытый каталог панели", () => withWorld(({ at, env, config }) => {
  for (const changes of [{ workDir: at("home", "project") }, { workDir: at("home") }, { dataDir: at("home", "data") }]) {
    const bad = { ...config, projects: [{ ...config.projects[0], ...changes }, config.projects[1]] };
    assert.throws(() => claudeDenyRules(bad, "a-bot", { env }), /внутри каталога панели/);
    assert.throws(() => codexIsolationPlan(bad, "a-cx", { env, platform: "linux" }), /внутри каталога панели/);
    assert.doesNotThrow(() => claudeDenyRules(bad, "b-bot", { env }), "агентов других проектов это не останавливает");
  }
  // Проект, содержащий каталог панели (например, вся домашняя папка): каталог закрыт.
  const around = { ...config, projects: [{ id: "a", workDir: at() }] };
  assert.ok(closes(claudeDenyRules(around, "a-bot", { env }).deny, at("home")));
}));

test("токены Claude и секретарей закрыты от Codex в любом проекте, от Claude — правилом .env", () => withWorld(({ at, env, config, put }) => {
  put("secretary/mine/secretary.json", JSON.stringify({ knowledgeDir: at("work", "a") }));
  put("secretary/none/secretary.json", "{broken");
  const solo = { projects: [config.projects[0]], agents: config.agents.filter((a) => a.project === "a") };
  for (const world of [config, solo]) {
    const { denied, profile } = codexIsolationPlan(world, "a-cx", { env, platform: "linux" });
    for (const agent of world.agents.filter((a) => a.engine === "claude")) {
      assert.ok(denied.some((dir) => isPathWithin(at("channels", agent.id, ".env"), dir)), agent.id);
    }
    for (const name of ["mine", "none"]) assert.ok(denied.some((dir) => isPathWithin(at("secretary", name, "secretary.json"), dir)), name);
    assert.equal(new Set(profile.filesystem.map(([path]) => path)).size, profile.filesystem.length, "без повторов");
    for (const agent of world.agents.filter((a) => a.engine === "claude")) {
      assert.ok(claudeDenyRules(world, agent.id, { env }).deny.includes(`Read(${claudeDenyPath(at("channels"))}/*/.env)`));
    }
  }
}));

test("токены Codex на Linux и macOS закрыты от всех агентов вместе с каталогом панели", () => withWorld(({ at, env, config }) => {
  for (const platform of ["linux", "darwin"]) {
    for (const id of ["a-cx", "b-cx"]) {
      const token = codexTokenPath(at("codex", id), { env, platform });
      for (const reader of ["a-cx", "b-cx"]) {
        const { denied, profile } = codexIsolationPlan(config, reader, { env, platform });
        assert.ok(denied.some((dir) => isPathWithin(token, dir)), `${reader} не читает токен ${id}`);
        // Ни одна открытая папка внутри закрытой не лежит.
        for (const [path, mode] of profile.filesystem.filter(([, m]) => m !== "none")) {
          if (path !== ":root") assert.ok(!isPathWithin(token, path), `${path}=${mode}`);
        }
      }
      for (const reader of ["a-bot", "b-bot"]) assert.ok(closes(claudeDenyRules(config, reader, { env }).deny, at("home")));
      assert.ok(isPathWithin(token, at("home")));
    }
  }
}));

test("чужая папка — ссылка: закрыты и ссылка, и настоящая папка", () => withWorld(({ at, env, config, link }) => {
  mkdirSync(at("real-b"));
  link(at("real-b"), at("link-b"));
  config.projects[1].workDir = at("link-b");
  const { deny } = claudeDenyRules(config, "a-bot", { env });
  assert.ok(closes(deny, at("link-b")));
  assert.ok(closes(deny, at("real-b")), "иначе настоящий путь открыт");
}));

test("агент подменил свою рабочую папку ссылкой внутрь чужого проекта — чужое остаётся закрытым", () => withWorld(({ at, env, config, link }) => {
  mkdirSync(at("work", "b", "inner"));
  renameSync(at("work", "a"), at("work", "a-old"));
  link(at("work", "b", "inner"), at("work", "a"));
  const { deny, skipped } = claudeDenyRules(config, "a-bot", { env });
  assert.ok(closes(deny, at("work", "b")));
  assert.deepEqual(skipped, []);
}));

test("чужой агент ссылкой не закроет другому проекту его папку", () => withWorld(({ at, env, config, link }) => {
  mkdirSync(at("work", "a", "sub"));
  for (const target of [at("work"), at("work", "a"), at("work", "a", "sub")]) {
    rmSync(at("data", "b"), { recursive: true, force: true });
    link(target, at("data", "b"));
    const { deny } = claudeDenyRules(config, "a-bot", { env });
    assert.ok(closes(deny, at("data", "b")));
    assert.ok(!closes(deny, target), target);
    rmSync(at("data", "b"), { recursive: true, force: true });
  }
}));

test("Codex: none — только на то, что не нужно песочницам; elevated нужна только на Windows", () => withWorld(({ at, env, config, put }) => {
  for (const platform of ["linux", "darwin"]) {
    const plan = codexIsolationPlan(config, "a-cx", { env, platform });
    assert.deepEqual([plan.needed, plan.problems, plan.warnings], [true, [], []]);
    const modes = Object.fromEntries(plan.profile.filesystem);
    assert.deepEqual(modes, {
      ":root": "read", [at("work", "a")]: "write", [at("codex", "a-cx", "state", "outbox")]: "write",
      ...Object.fromEntries([".git", ".claude", ".codex", ".agents"].map((name) => [join(at("work", "a"), name), "read"])),
      [at("home")]: "none", [at("channels", "a-bot")]: "none", [at("channels", "a-two")]: "none", [at("channels", "b-bot")]: "none",
      // Песочница Codex закрывает только папки: папка Claude — целиком, файлы входа — нет.
      [codexClaudeDir(env)]: "none", ...Object.fromEntries(engineSecretPaths(env).dirs.map((path) => [path, "none"])),
    });
    assert.ok(!plan.denied.some((path) => engineSecretPaths(env).files.includes(path)), "запрет файла песочница не исполняет — его нет в плане");
    assert.deepEqual(plan.readable.sort(), [at("codex", "b-cx"), at("data", "b"), at("work", "b")].sort());
    assert.equal(plan.profile.network, false);
  }
  const windows = () => codexIsolationPlan(config, "a-cx", { env, platform: "win32" });
  assert.equal(windows().profile, null);
  assert.match(windows().problems[0], /elevated/);
  put("codex-home/config.toml", "# [windows]\n[other]\nsandbox = \"elevated\"\n");
  assert.equal(windows().problems.length, 1, "другой раздел не считается");
  put("codex-home/config.toml", "[windows]\nsandbox = \"elevated\" # да\n");
  assert.ok(windows().profile);
}));

test("Codex: danger-full-access — отказ при других проектах и предупреждение при одном", () => withWorld(({ env, config }) => {
  const cx = { ...config.agents[2], sandbox: "danger-full-access" };
  const many = codexIsolationPlan({ ...config, agents: [cx, config.agents[3]] }, "a-cx", { env, platform: "linux" });
  assert.deepEqual([many.profile, many.problems.length, many.warnings.length], [null, 1, 0]);
  const solo = codexIsolationPlan({ projects: [config.projects[0]], agents: [cx] }, "a-cx", { env, platform: "linux" });
  assert.deepEqual([solo.profile, solo.problems.length, solo.warnings.length], [null, 0, 1]);
  const readOnly = codexIsolationPlan({ ...config, agents: [{ ...cx, sandbox: "read-only" }, config.agents[3]] }, "a-cx", { env, platform: "linux" });
  assert.ok(!readOnly.profile.filesystem.some(([, mode]) => mode === "write"));
}));

test("разговоры Claude: своя папка не закрывается, даже если её имя начинается как у чужого проекта", () => withWorld(({ at, env, config }) => {
  const cfg = { ...config, projects: [{ ...config.projects[0], workDir: at("work", "b-new") }, config.projects[1]] };
  const { deny } = claudeDenyRules(cfg, "a-bot", { env });
  const foreign = claudeDenyPath(join(at("profile"), ".claude", "projects", claudeProjectKey(at("work", "b"))));
  assert.ok(deny.includes(`Read(${foreign}/**)`), "чужой проект закрыт");
  assert.ok(!deny.includes(`Read(${foreign}-*/**)`), "«<чужой>-*» задел бы свою папку work-b-new");
  if (process.platform === "win32") assert.equal(claudeProjectKey("C:\\Users\\user\\Desktop\\Liver\\app"), "C--Users-user-Desktop-Liver-app");
  else assert.equal(claudeProjectKey("/home/user/Liver/app"), "-home-user-Liver-app");
}));

test("каталог секретаря закрыт агентам Claude и в своём проекте, и при одном проекте", () => withWorld(({ at, env, config, put }) => {
  put("secretary/mine/secretary.json", JSON.stringify({ knowledgeDir: at("work", "a") }));
  const solo = { projects: [config.projects[0]], agents: config.agents.filter((a) => a.project === "a") };
  for (const world of [config, solo]) {
    assert.ok(closes(claudeDenyRules(world, "a-bot", { env }).deny, at("secretary", "mine")), "сессия личного аккаунта");
  }
}));
