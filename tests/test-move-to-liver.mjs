// Переезд данных в Liver (install/move-to-liver.mjs) и выбор мест по метке (console-core/paths.mjs)
// на временном профиле: живые данные не трогаются, служба не участвует.
import test from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agentStateDir, codexAgentStateDir, consoleHome, desktopDir, LIVER_MARKER, liverDataRoot, liverDataTarget, secretaryRoot } from "../console-core/paths.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { compareTrees, listenerPids, moveData, moverAlive, planMove, recoverLiverMove, restoreDecisions, rollbackData } from "../install/move-to-liver.mjs";
import { recoverMove } from "../install/move-to-projects.mjs";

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
  return { home, env, config, done: () => removeTestDir(home) };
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

const pendingOf = (p) => join(p.home, "Desktop", "Liver", "data", "liver-move.pending.json");
/** Всё на прежних местах: данные, каталоги агентов; копий, метки и записи о переезде нет. */
function assertUntouched(p) {
  assert.equal(liverDataRoot(p.env), null);
  for (const rel of [".agent-console/config.json", ".claude/channels/a/session.id", ".codex/channels/b/state/state.json", ".secretary/acc/secretary.json"]) assert.ok(existsSync(join(p.home, rel)), rel);
  for (const rel of ["panel", "secretary", "agents/claude/a", "agents/codex/b"]) assert.ok(!existsSync(join(p.home, "Desktop", "Liver", "data", rel)), rel);
  assert.ok(!existsSync(pendingOf(p)));
}

test("метка не записалась — прежние папки вернулись, копий нет, переезд можно повторить", () => {
  const p = profile();
  try {
    const marker = join(p.home, "Desktop", "Liver", "data", LIVER_MARKER);
    // На месте метки — непустая папка: записать файл нельзя ни на одной системе.
    assert.throws(() => moveData({ env: p.env, config: p.config, keep: () => mkdirSync(join(marker, "x"), { recursive: true }) }));
    rmSync(marker, { recursive: true });
    assertUntouched(p);
    moveData({ env: p.env, config: p.config });
    assert.ok(liverDataRoot(p.env) && !existsSync(pendingOf(p)));
  } finally { p.done(); }
});

test("переезд оборвался (питание): отложено не всё — назад; не хватало только метки — вперёд", () => {
  for (const last of [false, true]) {
    const p = profile();
    try {
      let pending;
      const { moves, root } = moveData({ env: p.env, config: p.config, keep: () => { pending = JSON.parse(readFileSync(pendingOf(p), "utf8")); } });
      // Обрыв: метки ещё нет, запись о переезде есть, процесс переезда мёртв.
      rmSync(join(root, LIVER_MARKER));
      const panel = moves.find((m) => m.part === "panel");
      if (!last) renameSync(panel.old, panel.from);
      // Папка run с сокетами мостов — не данные: из-за неё сверенные копии не удаляются.
      else { mkdirSync(join(panel.from, "run"), { recursive: true }); writeFileSync(join(panel.from, "run", "a.sock"), ""); }
      writeFileSync(pendingOf(p), JSON.stringify({ ...pending, pid: process.ppid }));
      assert.equal(recoverLiverMove({ env: p.env }), false, "процесс переезда жив — не вмешиваться");
      writeFileSync(pendingOf(p), JSON.stringify({ ...pending, pid: 0 }));
      assert.equal(recoverLiverMove({ env: p.env }), true);
      if (last) {
        assert.equal(liverDataRoot(p.env), root);
        assert.deepEqual(JSON.parse(readFileSync(join(root, LIVER_MARKER), "utf8")).moves, moves);
        assert.ok(!existsSync(pendingOf(p)));
        rmSync(panel.from, { recursive: true });
        rollbackData({ env: p.env });
        assert.equal(readFileSync(join(p.home, ".claude", "channels", "a", "session.id"), "utf8"), "s-1", "откат по такой метке работает");
      } else assertUntouched(p);
      assert.equal(recoverLiverMove({ env: p.env }), false, "повтор — нечего делать");
    } finally { p.done(); }
  }
});

test("отложенная папка не вернулась — копии с ней не удаляются, её возвращает следующий запуск", () => {
  const p = profile();
  const original = fs.renameSync;
  const agent = join(p.home, ".claude", "channels", "a");
  try {
    // Каталог консоли не отложить, а уже отложенный агент не возвращается.
    fs.renameSync = (from, to) => {
      if (from === join(p.home, ".agent-console") || to === agent) throw Object.assign(new Error("EIO"), { code: "EIO" });
      return original(from, to);
    };
    syncBuiltinESMExports();
    const lines = [];
    assert.throws(() => moveData({ env: p.env, config: p.config, log: (line) => lines.push(line) }), (e) => /не отложить/.test(e.message) && e.stranded.length === 1);
    assert.ok(lines.some((line) => line.startsWith("ВНИМАНИЕ")));
    assert.ok(!existsSync(agent) && existsSync(pendingOf(p)));
    fs.renameSync = original;
    syncBuiltinESMExports();
    assert.equal(recoverLiverMove({ env: p.env }), true);
    assert.equal(readFileSync(join(agent, "session.id"), "utf8"), "s-1");
    assertUntouched(p);
  } finally { fs.renameSync = original; syncBuiltinESMExports(); p.done(); }
});

test("не вернулся один каталог консоли — следующий запуск ведёт назад: агенты уже на прежних местах", () => {
  const p = profile();
  const original = fs.renameSync;
  const home = join(p.home, ".agent-console");
  try {
    fs.renameSync = (from, to) => {
      if (to === home || to.endsWith(LIVER_MARKER)) throw Object.assign(new Error("EIO"), { code: "EIO" });
      return original(from, to);
    };
    syncBuiltinESMExports();
    assert.throws(() => moveData({ env: p.env, config: p.config }), (e) => e.stranded.length === 1);
    fs.renameSync = original;
    syncBuiltinESMExports();
    assert.ok(existsSync(join(p.home, ".claude", "channels", "a", "session.id")) && !existsSync(home));
    assert.equal(recoverLiverMove({ env: p.env }), true);
    assertUntouched(p);
  } finally { fs.renameSync = original; syncBuiltinESMExports(); p.done(); }
});

test("возврат оборванного переезда идёт у одного: второй запуск ждёт и ничего не двигает", () => {
  const p = profile();
  const original = fs.renameSync;
  try {
    let pending;
    const { moves, root } = moveData({ env: p.env, config: p.config, keep: () => { pending = JSON.parse(readFileSync(pendingOf(p), "utf8")); } });
    rmSync(join(root, LIVER_MARKER));
    const agent = moves.find((m) => m.part === "claude");
    renameSync(agent.old, agent.from);
    writeFileSync(pendingOf(p), JSON.stringify({ ...pending, pid: 0 }));
    // Второй приходит посреди первого — перед каждым его переименованием.
    let met = 0;
    fs.renameSync = (from, to) => {
      met += 1;
      for (const recover of [recoverLiverMove, recoverMove]) assert.throws(() => recover({ env: p.env, waitMs: 0 }), /уже заканчивает/);
      assert.ok(existsSync(from), "второй ничего не сдвинул");
      return original(from, to);
    };
    syncBuiltinESMExports();
    assert.equal(recoverLiverMove({ env: p.env }), true);
    fs.renameSync = original;
    syncBuiltinESMExports();
    assert.ok(met >= 3);
    assertUntouched(p);
    assert.equal(recoverMove({ env: p.env }), false, "второму делать нечего");
  } finally { fs.renameSync = original; syncBuiltinESMExports(); p.done(); }
});

test("жив ли переезд: номер процесса из записи старше загрузки системы ничего не значит", () => {
  const now = Date.UTC(2027, 0, 1, 12);
  const at = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  const check = (record, alive = true) => moverAlive(record, { isAlive: () => alive, now, upSeconds: 3600 });
  assert.equal(check({ pid: 5, at: at(30) }), true);
  assert.equal(check({ pid: 5, at: at(30) }, false), false);
  assert.equal(check({ pid: 5, at: at(90) }), false, "после перезагрузки номер достался другому");
  assert.equal(check({ pid: 5 }), true, "запись прежней версии без времени — по номеру");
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
  } finally { removeTestDir(home); }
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
  } finally { removeTestDir(home); }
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
