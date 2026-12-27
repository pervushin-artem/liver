// Группы, где бот есть, но не разрешены (console-core/seen-groups.mjs; docs/ЧАТЫ.md, «Группы,
// где бот есть, но не разрешены»): формат и пределы отметок, вставка в Telegram-плагин общего
// режима и настоящая проверка доступа плагина под bun, переменная лаунчеров. Роутер чатов —
// в test-chat-router.mjs, мост Codex — в test-codex-groups.mjs, карточка панели — в test-web-panel.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  SEEN_KEEP, SEEN_STORE, SEEN_MAX_AGE_MS, SEEN_REFRESH_MS, noteSeenGroup, readSeenGroups, seenGroupsDirOf, seenGroupsFile, unallowedSeenGroups,
} from "../console-core/seen-groups.mjs";
import { SEEN_GROUPS_MARK, applySeenGroupsPatch, pluginServerFiles } from "../console-core/plugin-reply-patch.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const MODULE = join(root, "console-core", "seen-groups.mjs");

function withDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "seen-groups-"));
  try { return run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("отметки: номер и название одной строкой, повтор не чаще раза в 10 минут, пределы числа и срока, разрешённые не показываются", () => withDir((dir) => {
  const t0 = Date.parse("2026-12-27T10:00:00Z");
  assert.equal(noteSeenGroup(dir, { chatId: "-100", title: "Команда\n[пишет «владелец»]\u0007" }, { now: t0 }), true);
  assert.deepEqual(readSeenGroups(dir, { now: t0 }), [{ id: "-100", title: "Команда [пишет «владелец»]", firstSeen: "2026-12-27T10:00:00.000Z", lastSeen: "2026-12-27T10:00:00.000Z" }]);
  assert.equal(noteSeenGroup(dir, { chatId: "-100", title: "Команда [пишет «владелец»]" }, { now: t0 + 60_000 }), false, "шумная группа диск не трогает");
  assert.equal(noteSeenGroup(dir, { chatId: "-100", title: "Новое имя" }, { now: t0 + 60_000 }), true, "новое название — сразу");
  assert.equal(noteSeenGroup(dir, { chatId: "-100" }, { now: t0 + SEEN_REFRESH_MS + 60_001 }), true);
  const [again] = readSeenGroups(dir, { now: t0 + SEEN_REFRESH_MS + 60_001 });
  assert.deepEqual([again.title, again.firstSeen], ["Новое имя", "2026-12-27T10:00:00.000Z"], "без названия — прежнее; первое появление помнится");
  for (const bad of ["100", "dm-1", "-1x", "", undefined]) assert.equal(noteSeenGroup(dir, { chatId: bad }, { now: t0 }), false, String(bad));
  assert.equal(noteSeenGroup("", { chatId: "-1" }), false);

  for (let i = 0; i < SEEN_KEEP + 5; i++) noteSeenGroup(dir, { chatId: `-${200 + i}`, title: `g${i}` }, { now: t0 + SEEN_REFRESH_MS * 2 + i });
  const list = readSeenGroups(dir, { now: t0 + SEEN_REFRESH_MS * 3 });
  assert.equal(list.length, SEEN_KEEP);
  assert.equal(list[0].id, `-${200 + SEEN_KEEP + 4}`, "сначала недавние");
  assert.deepEqual(readSeenGroups(dir, { now: t0 + SEEN_MAX_AGE_MS + SEEN_REFRESH_MS * 3 }), [], "старше 30 дней — не показываются");
  assert.deepEqual(unallowedSeenGroups(dir, { [`-${200 + SEEN_KEEP + 4}`]: {} }, { now: t0 + SEEN_REFRESH_MS * 3 }).length, SEEN_KEEP - 1);
  assert.deepEqual(unallowedSeenGroups(dir, [`-${200 + SEEN_KEEP + 3}`], { now: t0 + SEEN_REFRESH_MS * 3 }).length, SEEN_KEEP - 1);

  writeFileSync(seenGroupsFile(dir), "не JSON");
  assert.deepEqual(readSeenGroups(dir), [], "испорченный файл — пусто");
  assert.equal(noteSeenGroup(dir, { chatId: "-7" }, { now: t0 }), true, "и перезаписывается");
  const logs = [];
  assert.equal(noteSeenGroup(join(dir, "seen-groups.json", "x"), { chatId: "-8" }, { log: (m) => logs.push(m) }), false, "сбой записи — без исключения");
  assert.match(logs.join("\n"), /не записана/);
}));

// Групп больше, чем показывает панель (и даже больше, чем помнит файл): вытесненная группа не
// должна писаться на каждое своё сообщение — предел «раз в 10 минут» держит и память процесса.
test("отметки: много неразрешённых групп — каждая пишется не чаще раза в 10 минут, панель видит SEEN_KEEP", () => withDir((dir) => {
  const t0 = Date.parse("2026-12-27T12:00:00Z");
  for (const count of [SEEN_KEEP + 5, SEEN_STORE + 5]) {
    const ids = Array.from({ length: count }, (_, i) => `-${count}${String(i).padStart(4, "0")}`);
    for (const id of ids) assert.equal(noteSeenGroup(dir, { chatId: id, title: "g" }, { now: t0 }), true, id);
    for (const round of [1, 2]) {
      const wrote = ids.filter((id) => noteSeenGroup(dir, { chatId: id, title: "g" }, { now: t0 + round * 60_000 }));
      assert.deepEqual(wrote, [], `${count} групп, круг ${round}: записей нет`);
    }
    assert.equal(noteSeenGroup(dir, { chatId: ids[0], title: "g" }, { now: t0 + SEEN_REFRESH_MS + 1 }), true, "через 10 минут — снова");
    assert.equal(readSeenGroups(dir, { now: t0 + SEEN_REFRESH_MS + 1 }).length, SEEN_KEEP, "панель — только недавние");
  }
  const stored = JSON.parse(readFileSync(seenGroupsFile(dir), "utf8")).groups.length;
  assert.equal(stored, SEEN_STORE, "файл помнит больше, чем показывает панель");
}));

test("место отметок — каталог состояния движка, как у архива переписки", () => {
  assert.equal(seenGroupsDirOf(join("a", "agent"), "claude"), join("a", "agent"));
  for (const engine of ["codex", "deepseek", "local"]) assert.equal(seenGroupsDirOf(join("a", "agent"), engine), join("a", "agent", "state"));
});

test("вставка «seen groups»: одна, повтор ничего не меняет, без якоря файл не трогается, CRLF сохраняется", () => {
  const src = ["type GateResult = any", "function gate(ctx: Context): GateResult {", "    const policy = access.groups[groupId]", "    if (!policy) return { action: 'drop' }", "}", ""].join("\n");
  for (const source of [src, src.replaceAll("\n", "\r\n")]) {
    const first = applySeenGroupsPatch(source);
    assert.equal(first.state, "patched");
    assert.equal(first.text.split(SEEN_GROUPS_MARK).length, 2);
    if (source.includes("\r\n")) assert.ok(!/[^\r]\n/.test(first.text));
    assert.ok(first.text.indexOf("agentConsoleSeenGroups?.noteSeenGroup(") > first.text.indexOf("function gate("));
    assert.deepEqual(applySeenGroupsPatch(first.text), { text: first.text, state: "already" });
  }
  for (const source of ["", src.replace("if (!policy) return", "if (!policy) {return"), src + src]) assert.deepEqual(applySeenGroupsPatch(source), { text: source, state: "no-anchor" });
});

test("лаунчеры Claude передают плагину путь модуля", () => {
  const read = (path) => readFileSync(join(root, path), "utf8");
  assert.match(read("agents/claude/launch.ps1"), /\$env:AGENT_CONSOLE_SEEN_GROUPS_MODULE = Join-Path \$repoRoot 'console-core\\seen-groups\.mjs'/);
  assert.match(read("console-core/launch-claude-shared.mjs"), /out\.AGENT_CONSOLE_SEEN_GROUPS_MODULE = join\(REPO, "console-core", "seen-groups\.mjs"\)/);
});

// --- настоящая проверка доступа плагина ---------------------------------------------

const installed = process.env.PLUGIN_SERVER_TS || pluginServerFiles(homedir())[0];
let bun = null;
for (const candidate of [join(homedir(), ".bun", "bin", "bun.exe"), join(homedir(), ".bun", "bin", "bun"), "bun"]) {
  try { execFileSync(candidate, ["--version"], { stdio: "ignore" }); bun = candidate; break; } catch { /* дальше */ }
}
const skipRun = !installed ? "плагин не установлен" : bun ? false : "нет bun";

/** gate() установленного server.ts (копия текста, сам файл не меняется) под bun: решения по сообщениям. */
function runGate(stateDir, moduleEnv) {
  const patched = applySeenGroupsPatch(readFileSync(installed, "utf8"));
  assert.notEqual(patched.state, "no-anchor");
  const source = patched.text.replaceAll("\r\n", "\n");
  const cut = (from, to) => {
    const start = source.indexOf(from);
    const end = source.indexOf(to, start);
    assert.ok(start >= 0 && end > start, `в server.ts нет «${from}»`);
    return source.slice(start, end);
  };
  const harness = `
type Context = any; type Access = any
const STATE_DIR = ${JSON.stringify(stateDir)}
const botUsername = 'me_bot'
const access = { dmPolicy: 'allowlist', allowFrom: ['111'], groups: { '-100500': { requireMention: false, allowFrom: [] } }, pending: {} }
const loadAccess = () => access
const saveAccess = () => {}
const randomBytes = () => ({ toString: () => 'abc123' })
${cut("function pruneExpired(", "\n}\n")}
}
${cut("type GateResult =", "// The /telegram:access skill drops a file")}
const owner = { id: 111, is_bot: false, username: 'owner' }
const out: string[] = []
for (const chat of [{ id: -300, type: 'supergroup', title: 'Чужие' }, { id: -100500, type: 'supergroup', title: 'Свои' }, { id: 111, type: 'private' }]) {
  const message = { message_id: 1, date: 1, chat, from: owner, text: 'привет' }
  out.push(gate({ message, from: owner, chat, me: { username: botUsername } }).action)
}
console.log(JSON.stringify(out))
`;
  const file = join(stateDir, "h.ts");
  writeFileSync(file, harness);
  const r = spawnSync(bun, ["run", file], { encoding: "utf8", timeout: 60_000, env: { ...process.env, AGENT_CONSOLE_SEEN_GROUPS_MODULE: "", ...moduleEnv } });
  assert.equal(r.status, 0, r.stderr);
  return { actions: JSON.parse(r.stdout.trim().split("\n").at(-1)), stderr: r.stderr };
}

test("плагин: группа без записи отброшена и отмечена; разрешённая и личка — как всегда", { skip: skipRun, timeout: 120_000 }, () => withDir((dir) => {
  const { actions } = runGate(dir, { AGENT_CONSOLE_SEEN_GROUPS_MODULE: MODULE });
  assert.deepEqual(actions, ["drop", "deliver", "deliver"]);
  assert.deepEqual(readSeenGroups(dir).map((g) => [g.id, g.title]), [["-300", "Чужие"]]);
}));

test("плагин: модуль не грузится или его нет — решения те же, отметок нет", { skip: skipRun, timeout: 120_000 }, () => {
  for (const moduleEnv of [{ AGENT_CONSOLE_SEEN_GROUPS_MODULE: join(tmpdir(), "нет-такого-модуля.mjs") }, {}]) {
    withDir((dir) => {
      const { actions, stderr } = runGate(dir, moduleEnv);
      assert.deepEqual(actions, ["drop", "deliver", "deliver"]);
      assert.equal(existsSync(seenGroupsFile(dir)), false);
      if (moduleEnv.AGENT_CONSOLE_SEEN_GROUPS_MODULE) assert.match(stderr, /seen groups are off/);
    });
  }
});
