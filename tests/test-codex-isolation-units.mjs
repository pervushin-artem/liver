// Модули моста Codex, которые несут изоляцию и доступ: кого мост слушает
// (telegram-access.mjs), какой профиль прав он объявляет app-server и как
// проверяет его исполнением (sandbox-profile.mjs), сколько живёт дедупликация
// отправленных файлов (telegram-receipt-store.mjs).

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { verifyIsolation } from "./helpers/codex-checks.mjs";
import { createAccessGate } from "../codex-bridge/telegram-access.mjs";
import { appServerPermissionArgs, checkIsolation, deniedPaths, issueText, listCommand, parsePermissions, readCommand } from "../codex-bridge/sandbox-profile.mjs";
import { TextError, messageOf, translator } from "../console-core/i18n.mjs";
import { bridgeFile, bridgeSource } from "./helpers/bridge-source.mjs";
import {
  EFFECT_DEDUPE_WINDOW_MS, fingerprintTelegramEffect, fingerprintTelegramPayload, TelegramFileReceiptStore,
} from "../codex-bridge/telegram-receipt-store.mjs";

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, done: () => removeTestDir(dir) };
}

test("доступ: access.json перечитывается при изменении; без групп в нём — лишь личка и лишь допущенные", () => {
  const t = tempDir("ac-access-");
  try {
    const file = join(t.dir, "access.json");
    writeFileSync(file, JSON.stringify({ dmPolicy: "allowlist", allowFrom: ["111", "222"], groups: {} }));
    const gate = createAccessGate({ accessFile: file });
    assert.equal(gate.allows("111", "private"), true);
    assert.equal(gate.allows("222", "private"), true);
    assert.equal(gate.allows("333", "private"), false, "посторонний");
    assert.equal(gate.allows("111", "group", "-100"), false, "группы нет в списке — не слышна");
    assert.equal(gate.allows("111", "supergroup"), false);
    assert.equal(gate.primaryUserId(), "111");

    // Оператор убрал человека в веб-панели — мост перестаёт его слушать без перезапуска.
    writeFileSync(file, JSON.stringify({ dmPolicy: "allowlist", allowFrom: ["111"] }));
    utimesSync(file, new Date(), new Date(Date.now() + 5000));
    assert.equal(gate.allows("222", "private"), false, "убранный не слышен");

    writeFileSync(file, JSON.stringify({ dmPolicy: "disabled", allowFrom: ["111"] }));
    utimesSync(file, new Date(), new Date(Date.now() + 10_000));
    assert.equal(gate.allows("111", "private"), false, "личка закрыта");

    // Испорченный файл — никого, а не прежний список.
    writeFileSync(file, "{не json");
    utimesSync(file, new Date(), new Date(Date.now() + 15_000));
    assert.equal(gate.allows("111", "private"), false, "нечитаемый access.json закрывает доступ");
    rmSync(file);
    assert.equal(gate.allows("111", "private"), false, "пропавший access.json закрывает доступ");
  } finally { t.done(); }
});

test("доступ: агент старой схемы — один id из окружения, как было", () => {
  const gate = createAccessGate({ fallbackUserId: "555" });
  assert.equal(gate.allows("555", "private"), true);
  assert.equal(gate.allows("556", "private"), false);
  assert.equal(gate.primaryUserId(), "555");
});

test("профиль: разбор, обязательная база :root=read, аргументы app-server", () => {
  assert.equal(parsePermissions(""), null, "нет переменной — нет профиля");
  assert.throws(() => parsePermissions("{"), /не разбирается/);
  assert.throws(() => parsePermissions(JSON.stringify({ filesystem: [["C:\\x", "write"]] })), /:root/);
  assert.throws(() => parsePermissions(JSON.stringify({ filesystem: [[":root", "read"], ["C:\\x", "admin"]] })), /неверная запись/);

  const profile = parsePermissions(JSON.stringify({
    filesystem: [[":root", "read"], ["C:\\Проект \"Альфа\"", "write"], ["C:\\чужой токен", "none"]],
    network: true,
  }));
  assert.deepEqual(deniedPaths(profile), ["C:\\чужой токен"]);
  const args = appServerPermissionArgs(profile);
  assert.deepEqual(args.filter((_, i) => i % 2 === 0), ["-c", "-c", "-c"]);
  // Путь с кавычкой и обратными слэшами — корректная строка TOML (= JSON-экранирование).
  assert.equal(args[1], 'permissions.agentconsole.filesystem={":root"="read", "C:\\\\Проект \\"Альфа\\""="write", "C:\\\\чужой токен"="none"}');
  assert.equal(args[3], "permissions.agentconsole.network={enabled=true}");
  assert.equal(args[5], 'default_permissions="agentconsole"');
  assert.deepEqual(appServerPermissionArgs(null), []);
});

test("профиль: проверка исполнением различает запрет, его отсутствие и сломанную рабочую папку", async () => {
  const profile = parsePermissions(JSON.stringify({ filesystem: [[":root", "read"], ["C:\\w", "write"], ["C:\\secret", "none"], ["C:\\gone", "none"]] }));
  const existing = new Set(["C:\\w", "C:\\secret"]);
  const fake = (readable) => async (method, params) => {
    assert.equal(method, "command/exec");
    assert.equal(params.permissionProfile, "agentconsole");
    return { exitCode: readable(params.command.at(-1)) ? 0 : 1 };
  };
  const good = await verifyIsolation({ request: fake((p) => p === "C:\\w"), permissions: profile, workspace: "C:\\w", existingPaths: existing });
  assert.deepEqual(good, { ok: true, checked: 1, problems: [] }, "несуществующий путь не проверяется");

  const leaky = await verifyIsolation({ request: fake(() => true), permissions: profile, workspace: "C:\\w", existingPaths: existing });
  assert.equal(leaky.ok, false, "запрет, которого нет на деле, — провал");
  assert.match(leaky.problems.join(), /запрещённый путь читается: C:\\secret/);

  const blind = await verifyIsolation({ request: fake(() => false), permissions: profile, workspace: "C:\\w", existingPaths: existing });
  assert.equal(blind.ok, false, "песочница, не видящая рабочую папку, — тоже провал (иначе «всё закрыто» выглядело бы как изоляция)");

  const broken = await verifyIsolation({ request: async () => { throw new Error("app-server упал"); }, permissions: profile, workspace: "C:\\w", existingPaths: existing });
  assert.equal(broken.ok, false, "сбой проверки — не успех");

  // Для панели — ключи словаря: тот же итог на языке панели, по-русски — для журнала.
  const keyed = await checkIsolation({ request: fake(() => true), permissions: profile, workspace: "C:\\w", existingPaths: existing });
  assert.deepEqual(keyed.issues, [{ key: "isolation.problem.denied_readable", params: { path: "C:\\secret" } }]);
  assert.equal(issueText(keyed.issues[0]), leaky.problems[0]);
  assert.equal(issueText(keyed.issues[0], translator("en")), "a banned path is readable: C:\\secret");

  // Закрытый файл (вход движка) проверяется чтением, а не перечислением: dir видит запись
  // в открытой папке и «проходит», хотя содержимое закрыто (агент не стартовал, 04.12.2026).
  const seen = [];
  const files = { filesystem: [[":root", "read"], ["C:\\w", "write"], ["C:\\home\\auth.json", "none"], ["C:\\secret", "none"]], network: false };
  const asked = await checkIsolation({
    request: async (_method, params) => { seen.push(params.command); return { exitCode: params.command.includes("C:\\w") ? 0 : 1 }; },
    permissions: files, workspace: "C:\\w", existingPaths: new Set(["C:\\home\\auth.json", "C:\\secret"]),
    isFile: (path) => path.endsWith(".json"),
  });
  assert.equal(asked.ok, true, JSON.stringify(asked.issues));
  const forFile = seen.find((command) => command.includes("C:\\home\\auth.json"));
  const forDir = seen.find((command) => command.includes("C:\\secret"));
  assert.deepEqual(forFile, readCommand("C:\\home\\auth.json"), "файл — чтением");
  assert.deepEqual(forDir, listCommand("C:\\secret"), "папка — перечислением");
});

test("служба: ошибки опознания процесса — ключами, панель видит их на своём языке", () => {
  const error = new TextError("registry.service.process_not_stopped", { pid: 42 });
  assert.equal(error.message, "процесс 42 не завершился", "журнал службы — по-русски, как прежде");
  assert.equal(messageOf(error, translator("en")), "process 42 did not exit");
});

test("квитанции: повтор того же файла дедуплицируется сутки, позже — отправляется снова", async () => {
  const t = tempDir("ac-receipts-");
  try {
    let now = Date.parse("2026-10-31T10:00:00Z");
    const store = await TelegramFileReceiptStore.open(t.dir, { now: () => new Date(now) });
    const sha = "a".repeat(64);
    const identity = (key) => ({
      chatId: "1",
      idempotencyKey: key,
      payloadFingerprint: fingerprintTelegramPayload({ key, sha }),
      effectFingerprint: fingerprintTelegramEffect({ fileSha256: sha, caption: "обложка" }),
    });
    const first = await store.reserve(identity("k1"));
    assert.equal(first.acquired, true);
    const reference = { ...identity("k1"), reservationId: first.receipt.reservationId };
    await store.markSending(reference);
    await store.markSent(reference, { telegramMessageId: 10 });

    now += 3600_000;
    const retry = await store.reserve(identity("k2"));
    assert.equal(retry.acquired, false, "через час новый ключ на тот же файл не задваивает");

    now += EFFECT_DEDUPE_WINDOW_MS;
    const later = await store.reserve(identity("k3"));
    assert.equal(later.acquired, true, "через сутки повторная просьба — новая отправка");
  } finally { t.done(); }
});

test("квитанции: финальное вложение дедуплицируется в пределах хода", () => {
  const sha = "b".repeat(64);
  assert.equal(fingerprintTelegramEffect({ fileSha256: sha }), fingerprintTelegramEffect({ fileSha256: sha, scope: "" }), "пустой scope — прежний отпечаток");
  assert.notEqual(fingerprintTelegramEffect({ fileSha256: sha, scope: "final:turn-1" }), fingerprintTelegramEffect({ fileSha256: sha, scope: "final:turn-2" }));
});

// main() моста без Telegram не исполнить, поэтому здесь — порядок в его тексте.
// Что делают сами шаги, проверено исполнением выше и в test-codex-isolation-live.mjs.
test("мост: изоляция проверяется до первого хода и до опроса Telegram; доступ — через access.json", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = bridgeSource;
  const root = bridgeFile("bridge.mjs");
  const main = root.slice(root.indexOf("async function main()"), root.indexOf("function stateNotSaved"));
  const at = (needle) => main.indexOf(needle);
  // Запуск — startCodexBackend: app-server, затем проверка изоляции его же запросами; виден ходам
  // (publishBackend) — только после неё. Он же поднимает заново после сбоя.
  const backend = source.slice(source.indexOf("function startCodexBackend"), source.indexOf("function newAppServerClient"));
  assert.ok(backend.indexOf("await checkIsolationOrStop(client)") > backend.indexOf("await client.start()"), "проверка — на запущенном app-server");
  assert.ok(backend.indexOf("await checkIsolationOrStop(client)") < backend.indexOf("publishBackend(client)"), "готов — только после проверки");
  assert.ok(at("await startCodexBackend()") > 0 && at("await startCodexBackend()") < at("await initializeCodexThread("), "до создания thread");
  assert.ok(at("await startCodexBackend()") < at("await pollTelegram()"), "до приёма сообщений");
  const dispatch = bridgeFile("telegram-dispatch.mjs");
  const handle = dispatch.slice(dispatch.indexOf("async function handleUpdate"), dispatch.indexOf("async function reportInterrupted("));
  const admit = handle.slice(handle.indexOf("async function admit"));
  // Личка и группы — одно правило плагина (gateMessage): список, «только по упоминанию».
  const gate = admit.search(/if \(accessGate\.gate\(message, runtime\.botUsername\) !== "deliver"\) \{\s*console\.warn\([^\n]*\);\s*return null;/);
  assert.ok(gate > 0, "не допущенный — дальше не идёт");
  const passed = handle.search(/const admitted = await admit\(message\);\s*if \(!admitted\) return;/);
  assert.ok(passed > 0, "сообщение — только допущенного");
  for (const next of ["await handleGroupMessage(", "await handlePrivateMessage("]) {
    assert.ok(handle.indexOf(next) > passed, `доступ проверен раньше, чем ${next}`);
  }
});

test("ступени рассуждения: ядро и мост — один список", async () => {
  const { readFile } = await import("node:fs/promises");
  const { CODEX_EFFORTS } = await import("../console-core/config.mjs");
  const source = bridgeSource;
  assert.deepEqual(JSON.parse(/const EFFORT_LADDER = (\[[^\]]*\]);/.exec(source)[1]), CODEX_EFFORTS);
});

test("доступ при 2FA (static): действует переданный сверенный список, а файл — никогда", () => {
  const t = tempDir("ac-access-static-");
  try {
    const file = join(t.dir, "access.json");
    const write = (...allowFrom) => { writeFileSync(file, JSON.stringify({ dmPolicy: "allowlist", allowFrom })); utimesSync(file, new Date(), new Date(Date.now() + 5000)); };
    const approved = JSON.stringify({ dmPolicy: "allowlist", allowFrom: ["111"], groups: {}, mentionPatterns: [] });
    write("666"); // поправили после сверки, ещё до запуска моста
    const gate = createAccessGate({ accessFile: file, staticMode: true, approved, fallbackUserId: "666" });
    const check = () => assert.deepEqual([gate.allows("111", "private"), gate.allows("666", "private"), gate.primaryUserId()], [true, false, "111"]);
    check();
    write("111", "666");
    check();
    rmSync(file);
    check();
    write("666");
    for (const bad of ["", "{", "null", "[]", "{}", '{"allowFrom":"666"}', undefined]) {
      const closed = createAccessGate({ accessFile: file, staticMode: true, approved: bad, fallbackUserId: "666" });
      assert.deepEqual([closed.allows("666", "private"), closed.primaryUserId()], [false, ""], String(bad));
    }
    const off = createAccessGate({ accessFile: file, staticMode: true, approved: JSON.stringify({ dmPolicy: "disabled", allowFrom: ["111"] }) });
    assert.equal(off.allows("111", "private"), false);
    const live = createAccessGate({ accessFile: file, approved });
    assert.equal(live.allows("666", "private"), true, "негатив-контроль: без 2FA действует файл");
  } finally { t.done(); }
});

test("копия расхода для Codex: только окна и время, исходы различимы", async () => {
  const { mirrorUsage, usageMirrorPath } = await import("../codex-bridge/usage-mirror.mjs");
  const t = tempDir("ac-usage-mirror-");
  try {
    const source = join(t.dir, "usage.json");
    const stateDir = join(t.dir, "state");
    assert.equal(mirrorUsage(source, stateDir).outcome, "unchanged", "снимка нет и копии нет");
    writeFileSync(source, JSON.stringify({ five_hour: { used_percentage: 34.4, resets_at: 100 }, seven_day: null, captured_at: "2026-10-31T10:00:00Z", agent_id: "other-project-bot", extra: "x" }));
    assert.equal(mirrorUsage(source, stateDir).outcome, "copied");
    assert.deepEqual(JSON.parse(readFileSync(usageMirrorPath(stateDir), "utf8")), { captured_at: "2026-10-31T10:00:00Z", five_hour: { used_percentage: 34.4, resets_at: 100 } },
      "ровно расход: ни имени агента, ни прочих полей");
    rmSync(source);
    assert.equal(mirrorUsage(source, stateDir).outcome, "removed", "снимок пропал — старая копия не выдаётся за текущую");
    writeFileSync(source, "{испорчен");
    assert.equal(mirrorUsage(source, stateDir).outcome, "failed", "сбой — не «скопировано»");
  } finally { t.done(); }
});

test("мост обновляет копию расхода перед каждым ходом", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = bridgeSource;
  const submit = source.slice(source.indexOf("async function submitToCodex"), source.indexOf("async function submitToCodex") + 200).replace(/\n  /g, "\n");
  assert.match(submit, /^async function submitToCodex\(slot, chatId, messageId, input(?:, \{ foreign = false \} = \{\})?\) \{\r?\n\s+refreshUsageMirror\(\);/);
});
