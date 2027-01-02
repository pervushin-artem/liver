// Автозапуск на Linux и macOS (console-core/platform/autostart.mjs): файлы во временной
// папке, systemctl подменён. Настоящие systemd-analyze и plutil только проверяют файл —
// в системе ничего не включается.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  LABEL, UNIT, autostartEnv, autostartFile, autostartStatus, disableAutostart, enableAutostart, launchAgentPlist, serverUnit, systemdUnit,
} from "../console-core/platform/autostart.mjs";

const HARD = "/Папка с пробелом/100%/$HOME/\"q\"/a\\b/<&>";

test("в файл попадают только пути, без токенов и ключей", () => {
  assert.deepEqual(autostartEnv({
    PATH: "/a:/b", CODEX_HOME: "/c", AGENT_CONSOLE_HOME: " ", ANTHROPIC_API_KEY: "к", CLAUDE_CODE_OAUTH_TOKEN: "т", TELEGRAM_BOT_TOKEN: "т", AGENT_CONSOLE_AGENT_ID: "a",
  }), { PATH: "/a:/b", CODEX_HOME: "/c" });
});

test("особые знаки в путях не меняют смысл файла; перевод строки — отказ", () => {
  const unit = systemdUnit({ node: "/usr/bin/node", script: HARD, vars: { PATH: HARD } });
  const quoted = "/Папка с пробелом/100%%/$HOME/\\\"q\\\"/a\\\\b/<&>";
  assert.ok(unit.includes(`ExecStart=:"/usr/bin/node" "${quoted}" "--no-browser"\n`), unit);
  assert.ok(unit.includes(`Environment="PATH=${quoted}"\n`), unit);
  for (const line of ["KillMode=process", "Type=oneshot", "RemainAfterExit=yes", "WantedBy=default.target"]) assert.ok(unit.includes(`\n${line}\n`), line);
  const plist = launchAgentPlist({ node: "/usr/bin/node", script: HARD, vars: { PATH: HARD } });
  assert.equal(plist.split("/Папка с пробелом/100%/$HOME/\"q\"/a\\b/&lt;&amp;&gt;</string>").length, 3);
  assert.match(plist, /<key>AbandonProcessGroup<\/key><true\/>/);
  for (const make of [systemdUnit, launchAgentPlist]) {
    assert.throws(() => make({ node: "/n", script: "/x\nExecStartPre=/bin/evil" }), /управляющий знак/);
    assert.throws(() => make({ node: "/n", vars: { PATH: "/a\r/b" } }), /управляющий знак/);
  }
});

test("сервер без экрана: та же служба, но панель держит serve.mjs — остановка, перезапуск и журнал у systemd", () => {
  const unit = serverUnit({ node: "/usr/bin/node", script: HARD, vars: { PATH: "/bin" } });
  assert.ok(unit.includes(`ExecStart=:"/usr/bin/node" "/Папка с пробелом/100%%/$HOME/\\\"q\\\"/a\\\\b/<&>"\n`), unit);
  for (const line of ["Type=exec", "Restart=on-failure", "KillMode=process", "OOMPolicy=continue", "ExecReload=/bin/kill -HUP $MAINPID", 'Environment="LANG=C.UTF-8"']) assert.ok(unit.includes(`\n${line}\n`), line);
  assert.ok(serverUnit({ node: "/n", vars: { LANG: "ru_RU.UTF-8" } }).includes('"LANG=ru_RU.UTF-8"'));
  assert.throws(() => serverUnit({ node: "/n", script: "/x\nExecStartPre=/bin/evil" }), /управляющий знак/);
});

async function withHome(run) {
  const home = mkdtempSync(join(tmpdir(), "autostart-"));
  try { await run(home); } finally { removeTestDir(home); }
}

test("Linux: включить, повторить, выключить; сбой systemd не оставляет «включён»", () => withHome(async (home) => {
  const calls = [];
  const options = { platform: "linux", home, env: { PATH: "/bin" }, uid: 1000, node: "/usr/bin/node", control: async (...args) => { calls.push(args.join(" ")); } };
  assert.equal(autostartStatus(options), "off");
  const file = await enableAutostart(options);
  assert.equal(file, join(home, ".config", "systemd", "user", UNIT));
  assert.deepEqual([autostartStatus(options), calls], ["on", ["daemon-reload", `enable ${UNIT}`]], "включён, но сейчас не запускается");
  await enableAutostart(options);
  assert.match(readFileSync(file, "utf8"), /open\.mjs" "--no-browser"/);
  await enableAutostart({ ...options, headless: true });
  assert.match(readFileSync(file, "utf8"), /serve\.mjs"\n/, "служба одна: файл сменился, второго нет");
  await enableAutostart(options);

  const failing = { ...options, control: async () => { throw Object.assign(new Error("x"), { stderr: "нет systemd" }); } };
  const text = readFileSync(file, "utf8");
  await assert.rejects(enableAutostart({ ...failing, env: { PATH: "/new" } }), /нет systemd/);
  assert.equal(readFileSync(file, "utf8"), text, "прежний файл вернулся");
  await assert.rejects(disableAutostart(failing));
  assert.equal(autostartStatus(options), "on", "не выключился — так и говорит");

  calls.length = 0;
  await disableAutostart(options);
  assert.deepEqual([autostartStatus(options), calls], ["off", [`disable ${UNIT}`, "daemon-reload"]]);
  await disableAutostart(options);
  await assert.rejects(enableAutostart(failing), /нет systemd/);
  assert.equal(existsSync(file), false);
}));

test("macOS: файл без systemctl; чужой файл не меняется; root и Windows — отказ", () => withHome(async (home) => {
  const options = { platform: "darwin", home, env: { PATH: "/bin" }, uid: 501, node: "/usr/bin/node", control: () => assert.fail("systemctl на macOS") };
  const file = await enableAutostart(options);
  assert.equal(file, join(home, "Library", "LaunchAgents", `${LABEL}.plist`));
  await disableAutostart(options);
  assert.equal(existsSync(file), false);

  for (const platform of ["darwin", "linux"]) {
    const own = { ...options, platform };
    const target = autostartFile(own);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, "чужое");
    assert.equal(autostartStatus(own), "foreign");
    await assert.rejects(enableAutostart(own), /не меняю/);
    await assert.rejects(disableAutostart(own), /не меняю/);
    assert.equal(readFileSync(target, "utf8"), "чужое");
    rmSync(target);
    await assert.rejects(enableAutostart({ ...own, uid: 0 }), /root/);
    assert.equal(existsSync(target), false);
  }
  await assert.rejects(enableAutostart({ ...options, platform: "win32" }), /install\.ps1/);
}));

test("XDG_CONFIG_HOME учитывается, только если путь полный", () => {
  const at = (value) => autostartFile({ platform: "linux", home: "/h", env: { XDG_CONFIG_HOME: value } }).replaceAll("\\", "/");
  assert.equal(at("/cfg"), `/cfg/systemd/user/${UNIT}`);
  assert.equal(at("cfg"), `/h/.config/systemd/user/${UNIT}`);
});

const found = (program) => process.platform !== "win32" && !spawnSync(program, ["--version"], { windowsHide: true, stdio: "ignore" }).error;

test("systemd принимает файл с трудными путями", { skip: !(process.platform === "linux" && found("systemd-analyze")) && "нет systemd-analyze" }, () => withHome(async (home) => {
  const script = join(home, "Папка 100% $HOME", "open.mjs");
  mkdirSync(dirname(script));
  writeFileSync(script, "");
  const check = (text) => {
    const file = join(home, UNIT);
    writeFileSync(file, text);
    const r = spawnSync("systemd-analyze", ["--user", "verify", file], { windowsHide: true, encoding: "utf8", env: { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? home } });
    return `${r.status}\n${r.stdout}${r.stderr}`;
  };
  const unit = systemdUnit({ node: process.execPath, script, vars: { PATH: `${process.env.PATH}:/x y/100%` } });
  assert.ok(!check(unit).includes(UNIT), check(unit));
  const server = serverUnit({ node: process.execPath, script, vars: { PATH: process.env.PATH } });
  assert.ok(!check(server).includes(UNIT), check(server));
  assert.ok(check(unit.replace("Type=oneshot", "Type=нет-такого")).includes(UNIT), "негатив-контроль: ошибку в файле видно");
}));

test("macOS принимает файл с трудными путями", { skip: process.platform !== "darwin" && "только macOS" }, () => withHome(async (home) => {
  const file = join(home, "a.plist");
  writeFileSync(file, launchAgentPlist({ node: process.execPath, script: HARD, vars: { PATH: HARD } }));
  const read = (key) => spawnSync("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", file], { windowsHide: true, encoding: "utf8" });
  assert.equal(read("ProgramArguments.1").stdout.replace(/\n$/, ""), HARD);
  assert.equal(read("EnvironmentVariables.PATH").stdout.replace(/\n$/, ""), HARD);
}));
