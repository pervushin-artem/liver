// Переезд данных в Liver (install/move-to-liver.mjs) и выбор мест по метке (console-core/paths.mjs)
// на временном профиле: живые данные не трогаются, служба не участвует.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agentStateDir, codexAgentStateDir, consoleHome, desktopDir, LIVER_MARKER, liverDataRoot, liverDataTarget, secretaryRoot } from "../console-core/paths.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { compareTrees, listenerPids, moveData, planMove, restoreDecisions, rollbackData } from "../install/move-to-liver.mjs";

function profile() {
  const home = mkdtempSync(join(tmpdir(), "liver-"));
  const env = { USERPROFILE: home };
  const put = (rel, text) => { const p = join(home, rel); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, text); };
  put(".agent-console/config.json", "{}");
  put(".agent-console/service.json", '{"wanted":["claude:a"]}');
  put(".claude/channels/a/session.id", "s-1");
  put(".claude/channels/a/inbox/photo.jpg", "jpg");
  put(".claude/channels/telegram/access.json", "не наш");
  put(".codex/channels/b/state/state.json", '{"threadId":"t"}');
  put(".codex/channels/old/agent.json", '{"workspace":"x"}');
  put(".secretary/acc/secretary.json", "{}");
  put(".secretary/acc/operator-stop.json", "{}");
  const config = { agents: [{ id: "a", engine: "claude" }, { id: "b", engine: "codex" }, { id: "gone", engine: "claude" }] };
  return { home, env, config, done: () => rmSync(home, { recursive: true, force: true }) };
}

test("без метки — прежние места, с меткой — Liver\\data; переменные сильнее обоих", () => {
  const p = profile();
  try {
    assert.equal(consoleHome(p.env), join(p.home, ".agent-console"));
    assert.equal(agentStateDir("a", p.env), join(p.home, ".claude", "channels", "a"));
    mkdirSync(join(p.home, "Desktop", "Liver", "data"), { recursive: true });
    assert.equal(liverDataRoot(p.env), null, "папка без метки — переезд не завершён");
    writeFileSync(join(p.home, "Desktop", "Liver", "data", LIVER_MARKER), "{}");
    assert.equal(consoleHome(p.env), join(p.home, "Desktop", "Liver", "data", "panel"));
    assert.equal(agentStateDir("a", p.env), join(p.home, "Desktop", "Liver", "data", "agents", "claude", "a"));
    assert.equal(codexAgentStateDir("b", p.env), join(p.home, "Desktop", "Liver", "data", "agents", "codex", "b"));
    assert.equal(secretaryRoot(p.env), join(p.home, "Desktop", "Liver", "data", "secretary"));
    assert.equal(consoleHome({ ...p.env, AGENT_CONSOLE_HOME: join(p.home, "x") }), join(p.home, "x"));
  } finally { p.done(); }
});

test("переезд: копия сверена, решения службы сохранены, прежние папки отложены, чужое не тронуто", () => {
  const p = profile();
  try {
    const plan = planMove({ env: p.env, config: p.config });
    assert.deepEqual(plan.problems, []);
    assert.deepEqual(plan.moves.map((m) => m.id ?? m.part), ["panel", "a", "b", "old", "secretary"], "нет каталога — агент не переезжает; Codex старой схемы — переезжает");
    const result = moveData({ env: p.env, config: p.config, now: Date.UTC(2026, 11, 2, 22, 30), keep: (dirs) => restoreDecisions(dirs, Buffer.from("до остановки"), []) });
    assert.equal(liverDataRoot(p.env), join(p.home, "Desktop", "Liver", "data"));
    assert.equal(readFileSync(join(agentStateDir("a", p.env), "inbox", "photo.jpg"), "utf8"), "jpg");
    assert.equal(readFileSync(join(consoleHome(p.env), "service.json"), "utf8"), "до остановки");
    assert.ok(!existsSync(join(secretaryRoot(p.env), "acc", "operator-stop.json")), "секретаря остановила служба, а не владелец — снова работает");
    assert.equal(readFileSync(join(codexAgentStateDir("b", p.env), "state", "state.json"), "utf8"), '{"threadId":"t"}');
    assert.ok(!existsSync(join(p.home, ".agent-console")) && !existsSync(join(p.home, ".claude", "channels", "a")));
    assert.ok(existsSync(join(p.home, ".claude", "channels", "telegram", "access.json")), "не агент реестра — остаётся");
    assert.equal(result.oldRoot, join(p.home, "Desktop", "Liver", "data", "panel", "старые-данные-2026-12-02-22-30"), "прежние данные — внутри закрытого агентам каталога консоли");
    assert.ok(existsSync(join(result.oldRoot, "claude", "a", "session.id")));
    assert.match(planMove({ env: p.env, config: p.config }).problems.join(), /уже в/);

    writeFileSync(join(agentStateDir("a", p.env), "session.id"), "s-2");
    assert.throws(() => rollbackData({ env: p.env, serviceRunning: true }), /служба работает/);
    rollbackData({ env: p.env, now: Date.UTC(2026, 11, 3) });
    assert.equal(liverDataRoot(p.env), null);
    assert.equal(consoleHome(p.env), join(p.home, ".agent-console"));
    assert.equal(readFileSync(join(p.home, ".claude", "channels", "a", "session.id"), "utf8"), "s-2", "откат — с нынешними данными, а не со старой копией");
  } finally { p.done(); }
});

test("копия не совпала — ничего не изменилось; сверка ловит другое содержимое и лишнее", () => {
  const p = profile();
  try {
    assert.throws(() => moveData({ env: p.env, config: p.config, keep: () => { throw new Error("сбой после копии"); } }), /сбой после копии/);
    assert.equal(liverDataRoot(p.env), null);
    assert.ok(!existsSync(join(p.home, "Desktop", "Liver", "data", "panel")), "частичная копия убрана");
    assert.ok(existsSync(join(p.home, ".agent-console", "config.json")));
    const a = join(p.home, "cmp-a"); const b = join(p.home, "cmp-b");
    mkdirSync(a); mkdirSync(b);
    writeFileSync(join(a, "f"), "раз"); writeFileSync(join(b, "f"), "два"); writeFileSync(join(b, "extra"), "");
    const diff = compareTrees(a, b);
    assert.ok(diff.some((d) => d.startsWith("другое содержимое")) && diff.some((d) => d.startsWith("лишнее")));
    // Прежнюю папку не отложить (занята) — отложенные вернулись, копии нет, метки нет.
    assert.throws(() => moveData({ env: p.env, config: p.config, keep: () => rmSync(join(p.home, ".secretary"), { recursive: true }) }), /не отложить/);
    assert.equal(liverDataRoot(p.env), null);
    assert.ok(existsSync(join(p.home, ".claude", "channels", "a", "session.id")) && !existsSync(join(p.home, "Desktop", "Liver", "data", "agents", "claude", "a")));
    assert.match(planMove({ env: { ...p.env, AGENT_CONSOLE_HOME: a }, config: p.config }).problems.join(), /AGENT_CONSOLE_HOME/);
  } finally { p.done(); }
});

test("новая установка (прежнего каталога панели нет) — сразу Liver\data на любой системе", () => {
  const home = mkdtempSync(join(tmpdir(), "liver-fresh-"));
  try {
    const env = { USERPROFILE: home, HOME: home };
    assert.equal(consoleHome(env), join(liverDataTarget(env), "panel"));
    assert.equal(agentStateDir("a", env), join(liverDataTarget(env), "agents", "claude", "a"));
    assert.equal(liverDataRoot(env), null, "метки нет: переезжать нечего, но и переезд не завершён");
    // Прежний каталог появился (старая установка) — остаётся прежнее место, пока не перенесут.
    mkdirSync(join(home, ".agent-console"));
    assert.equal(consoleHome(env), join(home, ".agent-console"));
    // Одна папка run — сокеты запущенного моста на Linux и macOS, а не прежние данные.
    mkdirSync(join(home, ".agent-console", "run"));
    assert.equal(consoleHome(env), join(liverDataTarget(env), "panel"));
    writeFileSync(join(home, ".agent-console", "config.json"), "{}");
    assert.equal(consoleHome(env), join(home, ".agent-console"));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("рабочий стол Linux — из XDG_DESKTOP_DIR («Рабочий стол»), иначе Desktop", () => {
  const home = mkdtempSync(join(tmpdir(), "liver-xdg-"));
  try {
    const env = { USERPROFILE: home, HOME: home };
    assert.equal(desktopDir(env, "linux"), join(home, "Desktop"), "без user-dirs.dirs");
    mkdirSync(join(home, ".config"));
    writeFileSync(join(home, ".config", "user-dirs.dirs"), '# xdg\nXDG_DESKTOP_DIR="$HOME/Рабочий стол"\n');
    assert.equal(desktopDir(env, "linux"), join(home, "Рабочий стол"));
    assert.equal(desktopDir(env, "darwin"), join(home, "Desktop"), "macOS — всегда Desktop");
    writeFileSync(join(home, ".config", "user-dirs.dirs"), 'XDG_DESKTOP_DIR="$HOME/"\n');
    assert.equal(desktopDir(env, "linux"), join(home, "Desktop"), "рабочий стол = профиль — не кладём Liver в корень профиля");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// Удаление и переезд останавливают веб-панель на всех системах (16.12.2026, аудит систем).
test("кто слушает порт панели: Windows, macOS (lsof), Linux без lsof (ss)", () => {
  const seen = [];
  const answer = (table) => (bin, args) => { seen.push(bin); if (!(bin in table)) { const e = new Error("нет"); e.code = "ENOENT"; throw e; } return table[bin]; };
  assert.deepEqual(listenerPids(3000, { platform: "win32", exec: answer({ [windowsProgram("powershell.exe", { platform: "win32" })]: "4242\r\n4242\r\n" }), self: 1 }), [4242]);
  assert.deepEqual(listenerPids(3000, { platform: "darwin", exec: answer({ lsof: "311\n" }), self: 1 }), [311]);
  seen.length = 0;
  const ss = 'LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=777,fd=21))\n';
  assert.deepEqual(listenerPids(3000, { platform: "linux", exec: answer({ ss }), self: 1 }), [777]);
  assert.deepEqual(seen, ["lsof", "/usr/sbin/lsof", "ss"]);
  // lsof ничего не нашёл — выходит с кодом 1: пусто, без ошибки.
  const quiet = () => { const e = new Error("exit 1"); e.status = 1; e.stdout = ""; throw e; };
  assert.deepEqual(listenerPids(3000, { platform: "linux", exec: quiet }), []);
  assert.deepEqual(listenerPids(3000, { platform: "darwin", exec: answer({ lsof: "55\n" }), self: 55 }), [], "себя не останавливаем");
  assert.deepEqual(listenerPids("x", { exec: () => { throw new Error("не звать"); } }), []);
});
