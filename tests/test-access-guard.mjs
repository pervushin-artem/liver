// Кто может командовать агентом: второй фактор и одобренные списки.
// Всё на временных каталогах; Telegram — локальный поддельный сервер.
// Каждая защита проверяется по существу: что ИМЕННО не происходит без неё.

import { AGENT_ENV } from "./fixtures/clean-agent-env.mjs";   // первым: окружение сессии агента не участвует
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { LOCKOUT_MS, MAX_FAILURES } from "../console-core/guard-totp.mjs";
import {
  accessStatus, approvalTarget, approveAccess, approveAccessVerified, beginEnrollment, changeAccessApproved, changeManyWithCode,
  approvalStore, confirmEnrollment, describeChangeItems, disableAccess, enforceAtLaunch, forgetReach, getApproval, isEnrolled,
  readPending, readProjection, readReach, revertAccess, snapshotAll, verifyCode, writeApproval,
} from "../console-core/guard.mjs";
import { renderText, restrictToCurrentUser } from "../console-core/guard-store.mjs";
import { KINDS } from "../console-core/guard-kinds.mjs";
import { base32Decode, hotp, totp } from "../console-core/totp.mjs";
import { translator } from "../console-core/i18n.mjs";
import { withAllowedUser, withGroup, withoutAllowedUser, withoutGroup } from "../console-core/access.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** Одно изменение с кодом — как его делает guard-cli grant с одним агентом. */
const changeAccessWithCode = (kind, id, code, transform, options) => changeManyWithCode([{ kind, id, transform }], code, options)[0];
const OWNER = "1001";
const STRANGER = "6666";
const TOKEN = "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const T0 = 1_900_000_000_000;   // миллисекунды; далеко от «сейчас», чтобы часы машины не влияли

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "ac-guard-"));
  const env = {
    AGENT_CONSOLE_HOME: join(root, "home"),
    AGENT_CONSOLE_CLAUDE_CHANNELS: join(root, "channels"),
    AGENT_CONSOLE_CODEX_CHANNELS: join(root, "codex"),
    AGENT_CONSOLE_SECRETARY_HOME: join(root, "secretary"),
    USERPROFILE: root,
    // Тревога владельцу идёт на поддельный Bot API (env.AGENT_CONSOLE_TELEGRAM_API): подмена — только в тестах.
    AGENT_CONSOLE_TEST: "1",
  };
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  return { root, env, cleanup: () => removeTestDir(root) };
}

/** Включает 2FA на поддельных часах; code(n) — код n-го следующего шага. */
function enroll(env, { owner = OWNER } = {}) {
  const { secret } = beginEnrollment(env, { ownerUserId: owner, now: T0 });
  const key = base32Decode(secret);
  confirmEnrollment(env, totp(key, T0 / 1000), T0);
  let clock = T0;
  return {
    key,
    /** Следующий код и момент, когда его вводят. */
    next() { clock += 30_000; return { code: totp(key, clock / 1000), now: clock }; },
    get now() { return clock; },
  };
}

function writeAccess(env, id, access) {
  const dir = join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "access.json"), `${JSON.stringify(access, null, 2)}\n`);
  writeFileSync(join(dir, ".env"), `TELEGRAM_BOT_TOKEN=${TOKEN}\n`);
}
function readAccessFile(env, id) {
  return JSON.parse(readFileSync(join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, id, "access.json"), "utf8"));
}
function registry(env, ids) {
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({
    version: 1, projects: [{ id: "p", name: "P", workDir: env.USERPROFILE }],
    agents: ids.map((id) => ({ id, engine: "claude", project: "p" })),
  }));
}
const approve = (env, id) => writeApproval(env, "claude", id, readProjection("claude", id, { env }).projection, "test");

/** Поддельный Bot API: запоминает отправленное. */
async function fakeTelegram() {
  const sent = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      sent.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString() || "{}") });
      res.setHeader("Content-Type", "application/json");
      res.end('{"ok":true}');
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { sent, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

test("включение: только после верного кода, повторное — только с текущим кодом", () => {
  const { env, cleanup } = sandbox();
  try {
    const { secret } = beginEnrollment(env, { ownerUserId: OWNER, now: T0 });
    assert.equal(isEnrolled(env), false, "до подтверждения 2FA не действует");
    assert.throws(() => confirmEnrollment(env, "000000", T0), /неверный код/);
    assert.equal(isEnrolled(env), false);
    confirmEnrollment(env, totp(base32Decode(secret), T0 / 1000), T0);
    assert.equal(isEnrolled(env), true);
    assert.throws(() => beginEnrollment(env, { now: T0 }), /только с текущим кодом/, "чужой не перевыпустит секрет без кода");
    assert.throws(() => beginEnrollment(env, { currentCode: "123456", now: T0 + 30_000 }), /неверный код/);
    // Просроченное включение не принимается: секрет мог быть подсмотрен на экране.
    const { secret: late } = beginEnrollment(env, { currentCode: totp(base32Decode(secret), (T0 + 60_000) / 1000), now: T0 + 60_000 });
    assert.throws(() => confirmEnrollment(env, totp(base32Decode(late), (T0 + 700_000) / 1000), T0 + 700_000), /просрочено/);
  } finally { cleanup(); }
});

// Системные whoami и icacls по полному пути: в Git Bash первым в PATH стоит whoami из
// coreutils, который не знает /user (так же делает console-core/guard.mjs).
const systemTool = (name) => join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", name);

test("каталог секретов — только текущему пользователю (ACL без наследования)", { skip: process.platform !== "win32" }, () => {
  const { env, cleanup } = sandbox();
  try {
    enroll(env);
    const out = execFileSync(systemTool("icacls.exe"), [join(env.AGENT_CONSOLE_HOME, "security")], { windowsHide: true, encoding: "utf8" });
    const sid = /"(S-1-[0-9-]+)"/.exec(execFileSync(systemTool("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { windowsHide: true, encoding: "utf8" }))[1];
    const entries = out.split(/\r?\n/).filter((l) => /:\(/.test(l));
    assert.equal(entries.length, 1, `одна запись доступа, а не ${entries.length}`);
    assert.ok(!/\(I\)/.test(out), "наследованных записей нет");
    const user = execFileSync(systemTool("whoami.exe"), { windowsHide: true, encoding: "utf8" }).trim().toLowerCase();
    assert.ok(entries[0].toLowerCase().includes(user) || entries[0].includes(sid), "единственная запись — текущий пользователь");
  } finally { cleanup(); }
});

// Явные записи, которые уже стояли на каталоге, не переживают ограничения: прежний
// icacls /inheritance:r /grant:r снимал только наследованные, и на чистом раннере
// GitHub Actions у каталога секретов оставались SYSTEM и Администраторы. Здесь —
// чужие явные записи (Пользователи, Все) до ограничения; после — ровно одна запись.
test("ограничение каталога снимает и уже стоящие явные записи других учётных записей", { skip: process.platform !== "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "ac-acl-"));
  try {
    const dir = join(root, "secrets");
    mkdirSync(dir);
    execFileSync(systemTool("icacls.exe"), [dir, "/inheritance:d", "/grant", "*S-1-5-32-545:(OI)(CI)R", "/grant", "*S-1-1-0:(OI)(CI)M"], { windowsHide: true, stdio: "pipe" });
    const before = execFileSync(systemTool("icacls.exe"), [dir], { windowsHide: true, encoding: "utf8" }).split(/\r?\n/).filter((l) => /:\(/.test(l));
    assert.ok(before.length >= 3, "до ограничения на каталоге есть явные записи других учётных записей");
    restrictToCurrentUser(dir);
    restrictToCurrentUser(dir);   // повторно — тот же результат
    const out = execFileSync(systemTool("icacls.exe"), [dir], { windowsHide: true, encoding: "utf8" });
    const entries = out.split(/\r?\n/).filter((l) => /:\(/.test(l));
    assert.equal(entries.length, 1, `одна запись доступа, а не ${entries.length}`);
    assert.ok(!/\(I\)/.test(out), "наследованных записей нет");
    const user = execFileSync(systemTool("whoami.exe"), { windowsHide: true, encoding: "utf8" }).trim().toLowerCase();
    assert.ok(entries[0].toLowerCase().includes(user), "единственная запись — текущий пользователь");
    assert.match(entries[0], /\(OI\)\(CI\)\(F\)/, "полный доступ, наследуется файлами и подкаталогами");
    // Файл, созданный после ограничения, наследует ровно эту одну запись.
    writeFileSync(join(dir, "secret.txt"), "x");
    const file = execFileSync(systemTool("icacls.exe"), [join(dir, "secret.txt")], { windowsHide: true, encoding: "utf8" }).split(/\r?\n/).filter((l) => /:\(/.test(l));
    assert.equal(file.length, 1, `у файла одна запись, а не ${file.length}`);
  } finally { removeTestDir(root); }
});

test("неверные коды: пять подряд — блокировка, и тогда не проходит даже верный", () => {
  const { env, cleanup } = sandbox();
  try {
    const otp = enroll(env);
    let now = otp.now;
    for (let i = 1; i < MAX_FAILURES; i++) {
      const r = verifyCode(env, "000000", now);
      assert.equal(r.reason, "wrong");
      assert.equal(r.left, MAX_FAILURES - i);
    }
    assert.equal(verifyCode(env, "000000", now).locked, true);
    now += 30_000;
    const right = totp(otp.key, now / 1000);
    assert.equal(verifyCode(env, right, now).reason, "locked", "верный код во время блокировки отвергнут");
    now += LOCKOUT_MS;
    assert.equal(verifyCode(env, totp(otp.key, now / 1000), now).ok, true, "после срока — снова работает");
  } finally { cleanup(); }
});

test("повтор: принятый код второй раз не проходит", () => {
  const { env, cleanup } = sandbox();
  try {
    const otp = enroll(env);
    const { code, now } = otp.next();
    assert.equal(verifyCode(env, code, now).ok, true);
    assert.equal(verifyCode(env, code, now).reason, "replay");
    assert.equal(verifyCode(env, code, now + 5000).reason, "replay", "и через секунды, пока он ещё в окне");
  } finally { cleanup(); }
});

test("подпись одобрения: правка списка в approved.json и перенос под другой id — «подделано»", () => {
  const { env, cleanup } = sandbox();
  try {
    enroll(env);
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} });
    writeAccess(env, "b", { dmPolicy: "allowlist", allowFrom: [OWNER, STRANGER], groups: {} });
    approve(env, "a");
    assert.equal(accessStatus("claude", "a", { env }).state, "approved");
    const file = join(env.AGENT_CONSOLE_HOME, "security", "approved.json");
    const data = JSON.parse(readFileSync(file, "utf8"));
    // Перенос чужого одобрения: запись «a» под ключом «b» с исправленными полями.
    data.entries["claude:b"] = { ...data.entries["claude:a"], id: "b", projection: { ...data.entries["claude:a"].projection, allowFrom: [OWNER, STRANGER] } };
    data.entries["claude:a"].projection.allowFrom.push(STRANGER);
    writeFileSync(file, JSON.stringify(data));
    assert.equal(accessStatus("claude", "a", { env }).state, "tampered");
    assert.equal(accessStatus("claude", "b", { env }).state, "tampered");
  } finally { cleanup(); }
});

test("что считается расширением, а что сужением", () => {
  const { env, cleanup } = sandbox();
  try {
    enroll(env);
    const base = { dmPolicy: "allowlist", allowFrom: [OWNER, "2002"], groups: { "-100": { requireMention: true, allowFrom: [OWNER] } } };
    const cases = [
      ["тот же список, другой pending и оформление", { ...base, pending: { abc: {} }, ackReaction: "👍" }, "approved"],
      ["добавлен человек в личку", { ...base, allowFrom: [OWNER, "2002", STRANGER] }, "drift"],
      ["убран человек", { ...base, allowFrom: [OWNER] }, "narrowed"],
      ["новая группа", { ...base, groups: { ...base.groups, "-200": { requireMention: true, allowFrom: [OWNER] } } }, "drift"],
      ["группа без упоминания", { ...base, groups: { "-100": { requireMention: false, allowFrom: [OWNER] } } }, "drift"],
      ["у группы пустой список — любой участник", { ...base, groups: { "-100": { requireMention: true, allowFrom: [] } } }, "drift"],
      ["личка: allowlist → pairing", { ...base, dmPolicy: "pairing" }, "drift"],
      ["личка выключена", { ...base, dmPolicy: "disabled" }, "narrowed"],
      ["личка выключена, но дописан человек", { ...base, dmPolicy: "disabled", allowFrom: [OWNER, STRANGER] }, "drift"],
      ["шаблон упоминания", { ...base, mentionPatterns: [".*"] }, "drift"],
    ];
    for (const [name, access, expected] of cases) {
      writeAccess(env, "x", base);
      approve(env, "x");
      writeAccess(env, "x", access);
      assert.equal(accessStatus("claude", "x", { env }).state, expected, name);
    }
  } finally { cleanup(); }
});

test("тревога владельцу: адрес Bot API подменяется только в тестах и на петле", async () => {
  const { env, cleanup } = sandbox();
  const tg = await fakeTelegram();
  try {
    enroll(env);
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} });
    approve(env, "a");
    const widen = () => writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER, STRANGER], groups: {} });
    // Не тест — подмена не действует: токен не уходит на подставленный адрес.
    for (const bad of [{ AGENT_CONSOLE_TEST: "", AGENT_CONSOLE_TELEGRAM_API: tg.url }, { AGENT_CONSOLE_TELEGRAM_API: tg.url.replace("127.0.0.1", "example.invalid") }]) {
      widen();
      const decision = await enforceAtLaunch("claude", "a", { env: { ...env, ...bad }, fetchImpl: (...args) => globalThis.fetch(...args) });
      assert.equal(decision.start, true);
      assert.deepEqual(readAccessFile(env, "a").allowFrom, [OWNER], "откат — и без тревоги");
    }
    assert.equal(tg.sent.length, 0, "ничего не ушло на подменный адрес");
    // Негатив-контроль: в тесте и на петле — уходит.
    widen();
    await enforceAtLaunch("claude", "a", { env: { ...env, AGENT_CONSOLE_TELEGRAM_API: tg.url } });
    assert.equal(tg.sent.length, 1);
  } finally { tg.close(); cleanup(); }
});

test("запуск: расширение в обход панели откатывается, откладывается и уходит владельцу", async () => {
  const { env, cleanup } = sandbox();
  const tg = await fakeTelegram();
  try {
    env.AGENT_CONSOLE_TELEGRAM_API = tg.url;
    enroll(env);
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER], groups: {}, ackReaction: "👀" });
    approve(env, "a");
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER, STRANGER], groups: {}, ackReaction: "👀" });

    const decision = await enforceAtLaunch("claude", "a", { env });
    assert.equal(decision.start, true, "агент поднимается — но со старым списком");
    assert.equal(decision.enforced, true);
    const now = readAccessFile(env, "a");
    assert.deepEqual(now.allowFrom, [OWNER], "посторонний убран из файла");
    assert.deepEqual(JSON.parse(decision.snapshot), readProjection("claude", "a", { env }).projection, "агенту — ровно одобренное");
    assert.ok(!decision.snapshot.includes(STRANGER));
    const again = await enforceAtLaunch("claude", "a", { env });
    assert.deepEqual([again.state, again.snapshot], ["approved", decision.snapshot]);
    assert.equal(now.ackReaction, "👀", "прочие поля сохранены");
    assert.deepEqual(readPending(env, "claude", "a").projection.allowFrom, [OWNER, STRANGER], "изменение отложено, а не потеряно");

    assert.equal(tg.sent.length, 1, "владелец предупреждён");
    assert.equal(tg.sent[0].body.chat_id, OWNER, "адресат — владелец из одобренного, а не вписанный");
    assert.ok(tg.sent[0].url.includes(`/bot${TOKEN}/sendMessage`), "через бота этого агента");
    assert.ok(tg.sent[0].body.text.includes(STRANGER), "в тексте видно, кого вписали");
    const after = accessStatus("claude", "a", { env });
    assert.equal(after.state, "approved", "после отката — снова одобренный");
    assert.ok(after.pending?.changes.some((c) => c.includes(STRANGER)), "но отложенное видно в статусе — решение за владельцем");
  } finally { tg.close(); cleanup(); }
});

test("запуск: владельца нет в одобренном списке — бот ему не пишет (и вписанному тоже)", async () => {
  const { env, cleanup } = sandbox();
  const tg = await fakeTelegram();
  try {
    env.AGENT_CONSOLE_TELEGRAM_API = tg.url;
    enroll(env);
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: ["3003"], groups: {} });
    approve(env, "a");
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: ["3003", STRANGER], groups: {} });
    const decision = await enforceAtLaunch("claude", "a", { env });
    assert.equal(decision.alert.sent, false);
    assert.equal(tg.sent.length, 0);
    assert.deepEqual(readAccessFile(env, "a").allowFrom, ["3003"], "откат при этом всё равно состоялся");
  } finally { tg.close(); cleanup(); }
});

test("запуск: сужение принимается само; выключенная личка с дописанным — выключенной и остаётся", async () => {
  const { env, cleanup } = sandbox();
  try {
    enroll(env);
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER, "2002"], groups: {} });
    approve(env, "a");
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} });
    const narrowed = await enforceAtLaunch("claude", "a", { env, fetchImpl: async () => ({ ok: true }) });
    assert.equal(narrowed.state, "narrowed");
    assert.equal(narrowed.start, true);
    assert.deepEqual(readAccessFile(env, "a").allowFrom, [OWNER], "убранный НЕ возвращён откатом");
    assert.equal(accessStatus("claude", "a", { env }).state, "approved", "сужение стало одобренным");

    writeAccess(env, "a", { dmPolicy: "disabled", allowFrom: [OWNER, STRANGER], groups: {} });
    const killed = await enforceAtLaunch("claude", "a", { env, fetchImpl: async () => ({ ok: true }) });
    assert.equal(killed.state, "drift");
    assert.deepEqual(readAccessFile(env, "a"), { dmPolicy: "disabled", allowFrom: [OWNER], groups: {}, pending: {} });
    // При включении лички обратно посторонний не появится: в одобренном его нет.
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} });
    assert.equal(accessStatus("claude", "a", { env }).state, "drift", "включение лички — расширение, нужен код");
  } finally { cleanup(); }
});

test("запуск: не одобрено, подпись не сходится, файл испорчен — агент не поднимается", async () => {
  const { env, cleanup } = sandbox();
  try {
    enroll(env);
    writeAccess(env, "new", { dmPolicy: "allowlist", allowFrom: [STRANGER], groups: {} });
    const unapproved = await enforceAtLaunch("claude", "new", { env });
    assert.equal(unapproved.start, false);
    assert.equal(unapproved.state, "unapproved");

    writeAccess(env, "empty", { dmPolicy: "allowlist", allowFrom: [], groups: {} });
    const empty = await enforceAtLaunch("claude", "empty", { env });
    assert.equal(empty.start, true, "пустой список никому доступа не даёт — принимается");

    // Нет файла = дефолт плагина «pairing»: это доступ для любого написавшего.
    mkdirSync(join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, "nofile"), { recursive: true });
    assert.equal((await enforceAtLaunch("claude", "nofile", { env })).start, false);

    writeAccess(env, "bad", { dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} });
    approve(env, "bad");
    writeFileSync(join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, "bad", "access.json"), "{не json");
    const broken = await enforceAtLaunch("claude", "bad", { env });
    assert.equal(broken.start, false);
    assert.equal(broken.state, "error");
  } finally { cleanup(); }
});

test("без 2FA ничего не сверяется и не пишется (поведение до включения)", async () => {
  const { env, cleanup } = sandbox();
  try {
    writeAccess(env, "a", { dmPolicy: "pairing", allowFrom: [STRANGER], groups: {} });
    const decision = await enforceAtLaunch("claude", "a", { env });
    assert.deepEqual([decision.start, decision.enforced, decision.state], [true, false, "off"]);
    assert.equal(existsSync(join(env.AGENT_CONSOLE_HOME, "security", "approved.json")), false);
  } finally { cleanup(); }
});

test("одобрение отложенного — только с кодом; отказ возвращает одобренный", async () => {
  const { env, cleanup } = sandbox();
  try {
    const otp = enroll(env);
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} });
    approve(env, "a");
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER, "2002"], groups: {} });
    await enforceAtLaunch("claude", "a", { env, fetchImpl: async () => ({ ok: true }) });
    assert.deepEqual(readAccessFile(env, "a").allowFrom, [OWNER]);

    const { code, now } = otp.next();
    const { hash: expect } = approvalTarget("claude", "a", { env });
    assert.throws(() => approveAccess("claude", "a", "000000", { env, now, expect }), /неверный код/);
    assert.deepEqual(readAccessFile(env, "a").allowFrom, [OWNER], "без кода ничего не применено");
    approveAccess("claude", "a", code, { env, now, expect });
    assert.deepEqual(readAccessFile(env, "a").allowFrom, [OWNER, "2002"], "отложенное применено");
    assert.equal(accessStatus("claude", "a", { env }).state, "approved");
    assert.equal(readPending(env, "claude", "a"), null);

    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER, "2002", STRANGER], groups: {} });
    revertAccess("claude", "a", { env });
    assert.deepEqual(readAccessFile(env, "a").allowFrom, [OWNER, "2002"]);
  } finally { cleanup(); }
});

test("профили чатов (claude-chats): расширение до full без кода откатывается, сужение принимается, restricted ничего не даёт", async () => {
  const { env, cleanup } = sandbox();
  const tg = await fakeTelegram();
  const file = join(env.AGENT_CONSOLE_HOME, "agents", "a", "chats.json");
  const write = (chats) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify({ chats })); };
  const fullOf = () => Object.entries(JSON.parse(readFileSync(file, "utf8")).chats).filter(([, v]) => v.profile === "full").map(([k]) => k).sort();
  try {
    env.AGENT_CONSOLE_TELEGRAM_API = tg.url;
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} });
    // Без 2FA файл не сверяется — и роутер его тогда не читает вовсе (claude-router/chat-profiles.mjs).
    write({ "grp-1": { profile: "full" } });
    assert.equal((await enforceAtLaunch("claude-chats", "a", { env })).state, "off");
    enroll(env);
    const blocked = await enforceAtLaunch("claude-chats", "a", { env });
    assert.equal(blocked.start, false, "неодобренное расширение — агент не поднимается");
    writeApproval(env, "claude-chats", "a", readProjection("claude-chats", "a", { env }).projection, "test");
    assert.equal(accessStatus("claude-chats", "a", { env }).state, "approved");
    write({ "grp-1": { profile: "full" }, "grp-2": { profile: "full" }, "dm-9": { profile: "restricted" } });
    const drift = await enforceAtLaunch("claude-chats", "a", { env });
    assert.equal(drift.state, "drift", "новый чат с full — расширение");
    assert.deepEqual(fullOf(), ["grp-1"], "откат к одобренному: grp-2 больше не full");
    assert.equal(JSON.parse(readFileSync(file, "utf8")).chats["dm-9"]?.profile, "restricted", "ограничение сохранено");
    assert.equal(readPending(env, "claude-chats", "a")?.kind, "claude-chats", "изменение отложено для владельца");
    write({ "grp-1": { profile: "restricted" } });
    assert.equal((await enforceAtLaunch("claude-chats", "a", { env })).state, "narrowed", "снять full — сужение, принимается само");
    write({ "grp-1": { profile: "admin" } });
    assert.equal(accessStatus("claude-chats", "a", { env }).state, "drift", "неизвестный профиль — нестандартный вид, считается расширением");
  } finally { tg.close(); cleanup(); }
});

test("переезд: snapshot одобряет текущие списки всех видов агентов, повтор ничего не меняет", () => {
  const { env, cleanup } = sandbox();
  try {
    registry(env, ["a"]);
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} });
    mkdirSync(join(env.AGENT_CONSOLE_CODEX_CHANNELS, "cx"), { recursive: true });
    writeFileSync(join(env.AGENT_CONSOLE_CODEX_CHANNELS, "cx", "agent.json"), JSON.stringify({ name: "cx", allowedUserId: OWNER, model: "m" }));
    mkdirSync(join(env.AGENT_CONSOLE_SECRETARY_HOME, "sec"), { recursive: true });
    writeFileSync(join(env.AGENT_CONSOLE_SECRETARY_HOME, "sec", "secretary.json"), JSON.stringify({ token: TOKEN, operatorChatId: OWNER, businessOwnerUsername: "@Owner" }));

    const dry = snapshotAll({ env, dryRun: true });
    assert.deepEqual(dry.map((d) => `${d.kind}:${d.id}:${d.action}`).sort(), ["claude-chats:a:approve", "claude:a:approve", "codex:cx:approve", "secretary:sec:approve"]);
    assert.equal(existsSync(join(env.AGENT_CONSOLE_HOME, "security")), false, "пробный прогон до включения ничего не создаёт");
    assert.throws(() => snapshotAll({ env }), /сначала включите 2FA/);

    const otp = enroll(env);
    assert.throws(() => snapshotAll({ env, code: "000000", now: otp.next().now }), /неверный код/);
    const { code, now } = otp.next();
    snapshotAll({ env, code, now });
    for (const [kind, id] of [["claude", "a"], ["claude-chats", "a"], ["codex", "cx"], ["secretary", "sec"]]) {
      assert.equal(accessStatus(kind, id, { env }).state, "approved", `${kind}:${id}`);
    }
    const again = snapshotAll({ env });   // без кода: одобрять нечего
    assert.ok(again.every((p) => p.action === "unchanged"));
  } finally { cleanup(); }
});

// Путь файла доступа строится из id у всех видов, и у тех, чей путь собирает guard.mjs сам
// (прежний Codex, профили чатов, секретарь): негодный id — отказ ключом словаря, а не файл за
// пределами корня. Текст — на языке смотрящего, без вставок на чужом языке.
const CYRILLIC = /[\u0400-\u04FF]/;
test("негодный id агента: файл доступа не ищется за корнем, причина — на языке панели", () => {
  const { root, env, cleanup } = sandbox();
  try {
    // Чужой файл там, куда вывел бы «..\\x» из каждого корня: прочитай его сверка — у неё
    // была бы проекция с посторонним (негатив-контроль на сам обход).
    for (const base of [root, env.AGENT_CONSOLE_HOME]) {
      mkdirSync(join(base, "x"), { recursive: true });
      for (const name of ["access.json", "agent.json", "chats.json", "secretary.json"]) {
        writeFileSync(join(base, "x", name), JSON.stringify({ dmPolicy: "allowlist", allowFrom: [STRANGER], allowedUserId: STRANGER, operatorChatId: STRANGER }));
      }
    }
    const en = translator("en");
    const ru = translator("ru");
    // У агентов реестра — правило id; у видов, чей id — имя прежней папки (Codex старой схемы,
    // секретарь), — имя одной папки: «Old_Bot» прошлых версий читается (ниже).
    for (const kind of Object.keys(KINDS)) {
      for (const bad of ["..\\x", "../x", "a/b", "con", "", "..", ...(KINDS[kind].folderId ? [] : ["Bad_Id"])]) {
        const label = `${kind}:${JSON.stringify(bad)}`;
        assert.throws(() => readProjection(kind, bad, { env }), (e) => e.key === "guard.error.bad_id" && e.params.id === JSON.stringify(bad), label);
        const inEnglish = accessStatus(kind, bad, { env, t: en });
        assert.equal(inEnglish.state, "error", label);
        assert.equal(inEnglish.current, undefined, `${label}: чужой файл не прочитан`);
        assert.ok(inEnglish.error.includes(JSON.stringify(bad)) && !CYRILLIC.test(inEnglish.error), `${label}: ${inEnglish.error}`);
        const inRussian = accessStatus(kind, bad, { env, t: ru }).error;
        assert.ok(CYRILLIC.test(inRussian) && !/invalid|cannot|registry\.|guard\./.test(inRussian), `${label}: ${inRussian}`);
      }
    }
    // Негатив-контроль: годный id каждого вида читается как обычно.
    const put = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(value)); };
    writeAccess(env, "ok", { dmPolicy: "allowlist", allowFrom: [OWNER] });
    put(join(env.AGENT_CONSOLE_CODEX_CHANNELS, "ok", "access.json"), { dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} });
    put(join(env.AGENT_CONSOLE_HOME, "agents", "ok", "chats.json"), { chats: { [`dm-${OWNER}`]: { profile: "full" } } });
    put(join(env.AGENT_CONSOLE_CODEX_CHANNELS, "Old_Bot", "agent.json"), { allowedUserId: OWNER });
    put(join(env.AGENT_CONSOLE_SECRETARY_HOME, "Old_Bot", "secretary.json"), { operatorChatId: OWNER, businessOwnerUsername: "owner" });
    const readable = { claude: "ok", "codex-registry": "ok", "claude-chats": "ok", codex: "Old_Bot", secretary: "Old_Bot" };
    assert.deepEqual(Object.keys(readable).sort(), Object.keys(KINDS).sort(), "каждый вид проверен");
    for (const [kind, id] of Object.entries(readable)) {
      const status = accessStatus(kind, id, { env, t: en });
      assert.ok(status.state !== "error" && status.current && JSON.stringify(status.current).includes(OWNER), `${kind}:${id}: ${JSON.stringify(status)}`);
    }
  } finally { cleanup(); }
});

// Сверка с каталогом в аргументах (лаунчер секретаря и Codex старой схемы) берёт файл из
// каталога, но имя отложенного изменения — из id: «..» в нём вывел бы запись за security\pending.
test("сверка с каталогом: id с разделителями не выводит отложенное за пределы security\\pending", async () => {
  const { root, env, cleanup } = sandbox();
  try {
    enroll(env);
    const dir = join(root, "legacy");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "agent.json"), JSON.stringify({ allowedUserId: STRANGER }));
    const escaped = join(env.AGENT_CONSOLE_HOME, "escaped.json");
    await assert.rejects(enforceAtLaunch("codex", "x/../../../escaped", { env, dir, fetchImpl: async () => ({ ok: true }) }), (e) => e.key === "guard.error.bad_id");
    assert.equal(existsSync(escaped), false, "за пределами pending ничего не записано");
    // Негатив-контроль: годное имя прежней папки — отложенное в pending, агент не поднят.
    const decision = await enforceAtLaunch("codex", "Old_Bot", { env, dir, fetchImpl: async () => ({ ok: true }) });
    assert.equal(decision.start, false);
    assert.deepEqual(readdirSync(join(env.AGENT_CONSOLE_HOME, "security", "pending")), ["codex-Old_Bot.json"]);
  } finally { cleanup(); }
});

test("разовое одобрение всех: ошибка агента — на языке того, кто смотрит", () => {
  const { env, cleanup } = sandbox();
  try {
    // id вписан в реестр руками — реестр его не загрузил бы, а список сверки читает файл как есть.
    writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({ version: 1, projects: [], agents: [{ id: "Bad_Id", engine: "claude" }] }));
    const [inEnglish] = snapshotAll({ env, dryRun: true, t: translator("en") });
    assert.equal(inEnglish.action, "error");
    assert.ok(inEnglish.error.includes('"Bad_Id"') && !CYRILLIC.test(inEnglish.error), inEnglish.error);
    const [inRussian] = snapshotAll({ env, dryRun: true, t: translator("ru") });
    assert.ok(CYRILLIC.test(inRussian.error) && !/invalid|registry\./.test(inRussian.error), inRussian.error);
    assert.equal(snapshotAll({ env, dryRun: true })[0].error, inRussian.error, "без переводчика — по-русски, как прежде");
  } finally { cleanup(); }
});

test("Codex и секретарь: смена допущенного откатывается, остальные поля и токен целы", async () => {
  const { env, cleanup } = sandbox();
  try {
    enroll(env);
    const cxFile = join(env.AGENT_CONSOLE_CODEX_CHANNELS, "cx", "agent.json");
    mkdirSync(dirname(cxFile), { recursive: true });
    writeFileSync(cxFile, JSON.stringify({ name: "cx", allowedUserId: OWNER, model: "m" }));
    writeApproval(env, "codex", "cx", readProjection("codex", "cx", { env }).projection, "test");
    writeFileSync(cxFile, JSON.stringify({ name: "cx", allowedUserId: STRANGER, model: "m" }));
    assert.equal(accessStatus("codex", "cx", { env }).state, "drift");
    const decision = await enforceAtLaunch("codex", "cx", { env, dir: dirname(cxFile), fetchImpl: async () => ({ ok: true }) });
    assert.equal(decision.start, true);
    assert.deepEqual(JSON.parse(readFileSync(cxFile, "utf8")), { name: "cx", allowedUserId: OWNER, model: "m" });

    const secFile = join(env.AGENT_CONSOLE_SECRETARY_HOME, "sec", "secretary.json");
    mkdirSync(dirname(secFile), { recursive: true });
    writeFileSync(secFile, JSON.stringify({ token: TOKEN, operatorChatId: OWNER, businessOwnerUsername: "owner", draftMode: true }));
    writeApproval(env, "secretary", "sec", readProjection("secretary", "sec", { env }).projection, "test");
    writeFileSync(secFile, JSON.stringify({ token: TOKEN, operatorChatId: STRANGER, businessOwnerUsername: "owner", draftMode: true }));
    await enforceAtLaunch("secretary", "sec", { env, dir: dirname(secFile), fetchImpl: async () => ({ ok: true }) });
    assert.deepEqual(JSON.parse(readFileSync(secFile, "utf8")), { token: TOKEN, operatorChatId: OWNER, businessOwnerUsername: "owner", draftMode: true });

    // businessOwnerId меняет обслуживаемый аккаунт: добавить, сменить и убрать без кода нельзя.
    const write = (extra) => writeFileSync(secFile, JSON.stringify({ token: TOKEN, operatorChatId: OWNER, businessOwnerUsername: "owner", ...extra }));
    const settle = async () => {
      await enforceAtLaunch("secretary", "sec", { env, dir: dirname(secFile), fetchImpl: async () => ({ ok: true }) });
      return JSON.parse(readFileSync(secFile, "utf8")).businessOwnerId;
    };
    write({ businessOwnerId: "" });
    assert.equal(accessStatus("secretary", "sec", { env }).state, "approved", "пустое поле прежнее одобрение не ломает");
    write({ businessOwnerId: STRANGER });
    assert.equal(await settle(), undefined);
    write({ businessOwnerId: "777" });
    writeApproval(env, "secretary", "sec", readProjection("secretary", "sec", { env }).projection, "test");
    for (const extra of [{ businessOwnerId: STRANGER }, {}]) {
      write(extra);
      assert.equal(await settle(), "777", JSON.stringify(extra));
    }
  } finally { cleanup(); }
});

test("guard-cli enforce: JSON только ASCII (его читает PowerShell 5.1), отказ — код выхода 3", () => {
  const { env, cleanup } = sandbox();
  try {
    enroll(env);
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [STRANGER], groups: {} });
    const run = spawnSync(process.execPath, [join(ROOT, "console-core", "guard-cli.mjs"), "enforce", "--kind", "claude", "--id", "a", "--json"], { windowsHide: true,
      env: { ...process.env, ...env }, encoding: "utf8",
    });
    assert.equal(run.status, 3);
    assert.match(run.stdout, /^[\x20-\x7e\n]+$/, "в выводе только ASCII");
    const decision = JSON.parse(run.stdout);
    assert.equal(decision.start, false);
    assert.match(decision.message, /не одобрен/);

    const status = spawnSync(process.execPath, [join(ROOT, "console-core", "guard-cli.mjs"), "status", "--json"], { windowsHide: true, env: { ...process.env, ...env }, encoding: "utf8" });
    assert.equal(status.status, 0);
    assert.ok(!status.stdout.includes(readFileSync(join(env.AGENT_CONSOLE_HOME, "security", "totp.json"), "utf8").match(/"secret": "([A-Z2-7]+)"/)[1]), "секрет в статус не попадает");
  } finally { cleanup(); }
});

test("HOTP-шаг из будущего за окном не принимается (часы не подкрутить кодом наперёд)", () => {
  const { env, cleanup } = sandbox();
  try {
    const otp = enroll(env);
    const step = Math.floor(T0 / 1000 / 30);
    assert.equal(verifyCode(env, hotp(otp.key, step + 2), T0).ok, false);
  } finally { cleanup(); }
});

// --- находки ревью 31.10.2026 -----------------------------------------------------

test("файл не того вида (плагин читал бы его шире проекции) — расширение, откат пишет канонический вид", async () => {
  const { env, cleanup } = sandbox();
  try {
    enroll(env);
    const base = { dmPolicy: "allowlist", allowFrom: [OWNER], groups: { "-100": { requireMention: true, allowFrom: [OWNER] } } };
    const sneaky = [
      ["allowFrom строкой: includes() ищет подстроку", { ...base, allowFrom: `${OWNER} ${STRANGER}` }],
      ["requireMention: 0 — плагин читает «без упоминания»", { ...base, groups: { "-100": { requireMention: 0, allowFrom: [OWNER] } } }],
      ["mentionPatterns строкой — каждый символ как regex", { ...base, mentionPatterns: "." }],
      ["allowFrom числами", { ...base, allowFrom: [Number(OWNER)] }],
      ["неизвестная политика", { ...base, dmPolicy: "open" }],
    ];
    for (const [name, access] of sneaky) {
      writeAccess(env, "x", base);
      approve(env, "x");
      writeAccess(env, "x", access);
      assert.equal(accessStatus("claude", "x", { env }).state, "drift", name);
      const decision = await enforceAtLaunch("claude", "x", { env, fetchImpl: async () => ({ ok: true }) });
      assert.equal(decision.start, true, name);
      const now = readAccessFile(env, "x");
      assert.deepEqual([now.dmPolicy, now.allowFrom, now.groups["-100"].requireMention, now.mentionPatterns], ["allowlist", [OWNER], true, undefined], `${name}: файл в каноническом виде`);
    }
    writeAccess(env, "fresh", { dmPolicy: "allowlist", allowFrom: "" });
    assert.equal(accessStatus("claude", "fresh", { env }).state, "unapproved", "без одобрения файл не того вида не считается пустым");
  } finally { cleanup(); }
});

test("одобрение привязано к показанному: при отложенном и новом изменении одобряется отложенное, и только по его отпечатку", async () => {
  const { env, cleanup } = sandbox();
  try {
    enroll(env);
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} });
    approve(env, "a");
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER, STRANGER], groups: {} });
    await enforceAtLaunch("claude", "a", { env, fetchImpl: async () => ({ ok: true }) });
    writeAccess(env, "a", { dmPolicy: "pairing", allowFrom: [OWNER], groups: {} });
    const target = approvalTarget("claude", "a", { env });
    assert.equal(target.source, "pending");
    assert.ok(target.changes.some((c) => c.includes(STRANGER)), "показывается то, что будет одобрено");
    const currentHash = approvalTarget("claude", "a", { env }).hash;
    assert.throws(() => approveAccessVerified("claude", "a", { env, expect: "0".repeat(24) }), /изменился/);
    assert.deepEqual(readAccessFile(env, "a").allowFrom, [OWNER], "с чужим отпечатком ничего не записано");
    approveAccessVerified("claude", "a", { env, expect: currentHash });
    assert.deepEqual(readAccessFile(env, "a").allowFrom, [OWNER, STRANGER]);
  } finally { cleanup(); }
});

test("отмена без кода не возвращает убранного: поверх сужения она отказывает", () => {
  const { env, cleanup } = sandbox();
  try {
    enroll(env);
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER, STRANGER], groups: {} });
    approve(env, "a");
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} });
    assert.throws(() => revertAccess("claude", "a", { env }), /отменять нечего/);
    assert.deepEqual(readAccessFile(env, "a").allowFrom, [OWNER], "убранный не вернулся");
  } finally { cleanup(); }
});

test("2FA удалили в обход (секрет или ключ) — не «выключено», а подделка: агент не поднимается", async () => {
  const { env, cleanup } = sandbox();
  try {
    enroll(env);
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} });
    approve(env, "a");
    for (const name of ["totp.json", "guard.key"]) {
      const path = join(env.AGENT_CONSOLE_HOME, "security", name);
      const saved = readFileSync(path);
      rmSync(path);
      assert.equal(isEnrolled(env), false);
      const decision = await enforceAtLaunch("claude", "a", { env });
      assert.deepEqual([decision.state, decision.start], ["tampered", false], name);
      assert.match(decision.message, /файлы удалены/);
      writeFileSync(path, saved);
    }
    assert.equal(accessStatus("claude", "a", { env }).state, "approved", "вернули файлы — всё как было");
  } finally { cleanup(); }
});

test("следы прежней 2FA: включить заново поверх них нельзя ни из ядра, ни из guard-cli; папка целиком — можно", async () => {
  const { env, cleanup } = sandbox();
  try {
    enroll(env);
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} });
    approve(env, "a");
    const security = join(env.AGENT_CONSOLE_HOME, "security");
    for (const keep of ["totp.json", "guard.key", "approved.json"]) {
      const saved = Object.fromEntries(["totp.json", "guard.key", "approved.json"].map((name) => [name, readFileSync(join(security, name))]));
      for (const name of Object.keys(saved)) if (name !== keep) rmSync(join(security, name));
      assert.equal(isEnrolled(env), false, keep);
      assert.throws(() => beginEnrollment(env, { now: T0 }), /часть её файлов осталась/, `остался только ${keep}`);
      const cli = spawnSync(process.execPath, [join(ROOT, "console-core", "guard-cli.mjs"), "enroll", "--confirm", "000000"], { windowsHide: true, env: { ...process.env, ...env }, encoding: "utf8" });
      assert.notEqual(cli.status, 0, `guard-cli: остался только ${keep}`);
      assert.match(`${cli.stdout}${cli.stderr}`, /some of its files remain/, "язык не выбран — английский");
      assert.equal(existsSync(join(security, "totp.json")) && keep !== "totp.json", false, "новый секрет не записан");
      for (const [name, data] of Object.entries(saved)) writeFileSync(join(security, name), data);
    }
    // Начатое включение не подтверждается, если следы появились после начала.
    removeTestDir(security);
    const { secret } = beginEnrollment(env, { now: T0 });
    mkdirSync(security, { recursive: true });
    writeFileSync(join(security, "approved.json"), "{}");
    assert.throws(() => confirmEnrollment(env, totp(base32Decode(secret), T0 / 1000), T0), /часть её файлов осталась/);
    // Выход из документации: папка целиком — одобрений нет, агента одобряют заново.
    removeTestDir(security);
    enroll(env);
    assert.equal(accessStatus("claude", "a", { env }).state, "unapproved");
  } finally { cleanup(); }
  // Лаунчер считает 2FA включённой по тем же следам, по которым ядро отказывает во включении.
  const ps = readFileSync(join(ROOT, "panel", "agent-config.ps1"), "utf8");
  const listed = /function Test-AgentAccessGuardEnrolled \{[\s\S]*?@\(([^)]*)\)/.exec(ps)?.[1].match(/'[^']+'/g).map((s) => s.slice(1, -1)).sort();
  assert.deepEqual(listed, ["approved.json", "guard.key", "totp.json"]);
  const core = readFileSync(join(ROOT, "console-core", "guard-totp.mjs"), "utf8");
  assert.match(core, /return \["approved", "totp", "key"\]\.some\(/, "guardRemnants — те же три файла");
});

test("«личка: закрыта» не возвращает убранных после одобрения: список — общая часть одобренного и файла", async () => {
  const { env, cleanup } = sandbox();
  try {
    enroll(env);
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER, "2002"], groups: { "-100": { requireMention: true, allowFrom: [OWNER] } } });
    approve(env, "a");
    // Владелец убрал человека и группу в терминале (сужение принимается само), кто-то дописал чужого.
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER, STRANGER], groups: {} });
    const target = disableAccess("claude", "a", { env });
    assert.deepEqual([target.dmPolicy, target.allowFrom, target.groups], ["disabled", [OWNER], {}]);
    const file = readAccessFile(env, "a");
    assert.deepEqual([file.dmPolicy, file.allowFrom, file.groups], ["disabled", [OWNER], {}], "ни убранных, ни дописанного");
    assert.equal(accessStatus("claude", "a", { env }).state, "approved", "одобрено ровно то, что в файле");
    assert.deepEqual(getApproval(env, "claude", "a").projection.groups, {});
  } finally { cleanup(); }
});

test("уровень «весь компьютер» уходит с агентом: forgetReach убирает только его", async () => {
  const { env, cleanup } = sandbox();
  try {
    enroll(env);
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} });
    approve(env, "a");
    writeApproval(env, "reach", "a", { level: "computer" }, "code");
    writeApproval(env, "reach", "b", { level: "computer" }, "code");
    assert.equal(readReach("a", env), "computer");
    assert.equal(forgetReach("a", env), true);
    assert.equal(forgetReach("a", env), false, "второй раз убирать нечего");
    assert.deepEqual([readReach("a", env), readReach("b", env)], ["project", "computer"]);
    assert.equal(accessStatus("claude", "a", { env }).state, "approved", "список доступа и подписи остальных не задеты");
  } finally { cleanup(); }
});
test("описание изменения: списки и объекты печатаются читаемо, пустое к пустому не шумит", () => {
  const lines = describeChangeItems("codex-registry", null, {
    dmPolicy: "allowlist",
    allowFrom: "1",
    groups: { "-100": { allowFrom: [] } },
    mentionPatterns: [],
  });
  assert.deepEqual(lines.map((item) => renderText(item, translator("ru"))), [
    "dmPolicy: «» → «allowlist»",
    "allowFrom: «» → «1»",
    'groups: «» → «{"-100":{"allowFrom":[]}}»',
  ]);
  const same = { dmPolicy: "allowlist", groups: { "-1": { allowFrom: ["2"] } } };
  assert.deepEqual(describeChangeItems("codex-registry", structuredClone(same), same), []);
});

// Хранилище прохода: у многих агентов тот же ответ, что у каждого по отдельности, а файл, который
// не читается, — отказ каждому. Отозванное видно следующему проходу.
test("хранилище одобрений на один проход: тот же ответ, что без него; отзыв виден следующему проходу; испорченное — отказ каждому", () => {
  const { env, cleanup } = sandbox();
  try {
    enroll(env);
    const allow = (id, ...allowFrom) => writeAccess(env, id, { dmPolicy: "allowlist", allowFrom, groups: {} });
    for (const id of ["a", "b", "c"]) allow(id, OWNER);
    for (const id of ["a", "b"]) approve(env, id);
    allow("b", OWNER, STRANGER);
    const states = (store) => ["a", "b", "c"].map((id) => accessStatus("claude", id, { env, ...(store ? { store } : {}) }).state);
    assert.deepEqual(states(), ["approved", "drift", "unapproved"]);
    const store = approvalStore(env);
    assert.deepEqual(states(store), states());
    const alone = approvalTarget("claude", "b", { env });
    assert.deepEqual(approvalTarget("claude", "b", { env, store, status: accessStatus("claude", "b", { env, store }) }), alone, "отпечаток тот же");

    writeApproval(env, "claude", "a", { dmPolicy: "allowlist", allowFrom: [], groups: {}, mentionPatterns: [] }, "test");
    assert.deepEqual(states(approvalStore(env)), ["drift", "drift", "unapproved"], "отозванное — не «одобрено» уже в следующем проходе");
    writeFileSync(join(env.AGENT_CONSOLE_HOME, "security", "approved.json"), "{");
    assert.deepEqual(states(approvalStore(env)), ["tampered", "tampered", "tampered"], "не читается — отказ каждому, а не «одобрений нет»");
  } finally { cleanup(); }
});

// grant: изменение и одобрение одной командой. Неверный код не оставляет изменения
// ни в файле, ни отложенным; верный — человек допущен и список одобрен.
test("guard-cli grant: неверный код откатывает изменение, верный — добавляет и одобряет", () => {
  const { env, cleanup } = sandbox();
  try {
    const now = Date.now();
    const { secret } = beginEnrollment(env, { ownerUserId: OWNER, now });
    const key = base32Decode(secret);
    confirmEnrollment(env, totp(key, now / 1000 - 30), now);
    writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({ version: 1, projects: [{ id: "p", workDir: env.AGENT_CONSOLE_HOME }], agents: [{ id: "a", engine: "claude", project: "p" }] }));
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [], groups: {} });
    snapshotAll({ env, code: totp(key, now / 1000), now });
    const cli = (...args) => spawnSync(process.execPath, [join(ROOT, "console-core", "guard-cli.mjs"), ...args], { windowsHide: true, env: { ...process.env, ...env }, encoding: "utf8" });

    const bad = cli("grant", "a", "--user", STRANGER, "--code", "000000");
    assert.notEqual(bad.status, 0);
    assert.deepEqual(readAccessFile(env, "a").allowFrom, [], "неверный код — файл как был");
    assert.equal(accessStatus("claude", "a", { env }).pending, null, "и отложенного нет");

    const good = cli("grant", "a", "--user", OWNER, "--code", totp(key, Date.now() / 1000 + 30));
    assert.equal(good.status, 0, good.stderr);
    assert.deepEqual(readAccessFile(env, "a").allowFrom, [OWNER]);
    assert.equal(accessStatus("claude", "a", { env }).state, "approved");
  } finally { cleanup(); }
});

test("guard-cli grant: несколько изменений у нескольких агентов — одним кодом; не годится одно — не меняется ничего", () => {
  const { env, cleanup } = sandbox();
  try {
    const now = Date.now();
    const { secret } = beginEnrollment(env, { ownerUserId: OWNER, now });
    const key = base32Decode(secret);
    confirmEnrollment(env, totp(key, now / 1000 - 30), now);
    writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({ version: 1, projects: [{ id: "p", workDir: env.AGENT_CONSOLE_HOME }],
      agents: [{ id: "a", engine: "claude", project: "p" }, { id: "b", engine: "claude", project: "p" }] }));
    const start = { dmPolicy: "allowlist", allowFrom: [OWNER, STRANGER], groups: { "-100": { requireMention: true, allowFrom: [OWNER, STRANGER] } } };
    for (const id of ["a", "b"]) writeAccess(env, id, start);
    snapshotAll({ env, code: totp(key, now / 1000), now });
    const cli = (...args) => spawnSync(process.execPath, [join(ROOT, "console-core", "guard-cli.mjs"), ...args], { windowsHide: true, env: { ...process.env, ...env }, encoding: "utf8" });
    const files = () => ["a", "b"].map((id) => readFileSync(join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, id, "access.json"), "utf8"));
    const before = files();

    for (const [args, why] of [
      [["a,нет", "--remove-user", STRANGER], "нет агента"], [["a,b", "--remove-user", "x"], "не id"], [["a,b"], "нет изменений"],
      [["a,b", "--remove-user", STRANGER, "--remove-group", "-100", "--code", "000000"], "неверный код"],
    ]) {
      const r = cli("grant", ...args, ...(args.includes("--code") ? [] : ["--code", totp(key, now / 1000)]));
      assert.notEqual(r.status, 0, why);
      assert.deepEqual(files(), before, why);
    }
    writeAccess(env, "b", { ...start, allowFrom: [OWNER, STRANGER, "777"] });
    const bypassed = files();
    assert.notEqual(cli("grant", "a,b", "--remove-user", STRANGER, "--code", totp(key, now / 1000)).status, 0);
    assert.deepEqual(files(), bypassed, "у одного список изменён в обход — не тронут и второй");
    writeAccess(env, "b", start);

    const r = cli("grant", "claude:a, b", "--remove-user", STRANGER, "--remove-group", "-100", "--code", totp(key, now / 1000 + 30));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim().split("\n").length, 2, r.stdout);
    for (const id of ["a", "b"]) {
      const access = JSON.parse(readFileSync(join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, id, "access.json"), "utf8"));
      assert.deepEqual([access.allowFrom, access.groups], [[OWNER], {}], id);
      assert.equal(accessStatus("claude", id, { env }).state, "approved", id);
    }
    assert.throws(() => changeManyWithCode([], "1", { env }), /нет изменений|no changes/);
  } finally { cleanup(); }
});

test("язык показа не влияет на отпечаток одобрения: ru и en дают тот же hash, одобрение по нему проходит", async () => {
  const { translator, writeLanguage } = await import("../console-core/i18n.mjs");
  const { env, cleanup } = sandbox();
  try {
    enroll(env);
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} });
    approve(env, "a");
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [OWNER, STRANGER], groups: { "-100": { allowFrom: [] } } });
    writeLanguage(env, "en");
    const sent = [];
    await enforceAtLaunch("claude", "a", { env, fetchImpl: async (_, init) => { sent.push(JSON.parse(init.body).text); return { ok: true }; } });
    assert.ok(sent[0].startsWith(`${translator("en")("panel.service_prefix")} WARNING. Agent Claude a:`), `владельцу в Telegram — на языке панели и с пометкой панели: ${sent[0]}`);
    assert.ok(sent[0].includes(`added to DMs: ${STRANGER}`), sent[0]);
    const ru = approvalTarget("claude", "a", { env, t: translator("ru") });
    const en = approvalTarget("claude", "a", { env, t: translator("en") });
    assert.equal(ru.source, "pending");
    assert.equal(ru.hash, en.hash);
    assert.ok(ru.changes.includes(`добавлены в личку: ${STRANGER}`), ru.changes.join("; "));
    assert.ok(en.changes.includes(`added to DMs: ${STRANGER}`), en.changes.join("; "));
    assert.ok(en.changes.some((c) => c.includes("ANY member")), en.changes.join("; "));
    const status = accessStatus("claude", "a", { env, t: translator("en") });
    assert.ok(status.pending.changes.includes(`added to DMs: ${STRANGER}`), "отложенное тоже переводится");
    approveAccessVerified("claude", "a", { env, expect: en.hash });
    assert.deepEqual(readAccessFile(env, "a").allowFrom, [OWNER, STRANGER]);
  } finally { cleanup(); }
});

// Команды владельца говорят на языке панели (settings.json; не выбран — английский).
// Решение enforce читает лаунчер — оно по-русски при любом языке.
test("guard-cli и model-cli: вывод на языке панели, enforce — по-русски", async () => {
  const { writeLanguage } = await import("../console-core/i18n.mjs");
  const { env, cleanup } = sandbox();
  try {
    writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({ version: 1, projects: [{ id: "p", workDir: env.AGENT_CONSOLE_HOME }], agents: [{ id: "a", engine: "claude", project: "p" }] }));
    writeAccess(env, "a", { dmPolicy: "allowlist", allowFrom: [STRANGER], groups: {} });
    const run = (script, ...args) => spawnSync(process.execPath, [join(ROOT, "console-core", script), ...args], { windowsHide: true, env: { ...process.env, ...env }, encoding: "utf8" });
    const guard = (...args) => run("guard-cli.mjs", ...args);

    // Язык не выбран — английский.
    assert.match(guard("status").stdout, /^2FA is NOT on: node console-core\/guard-cli\.mjs enroll\nclaude:a: 2FA is off, not checked$/m);
    assert.match(guard("help").stdout, /^ {2}approve <agent> \[--code <code>\] +approve the pending/m);
    const unknown = guard("approve", "nobody");
    assert.equal(unknown.status, 1);
    assert.equal(unknown.stderr.trim(), "Error: no agent nobody");
    assert.equal(guard("grant", "zz", "--user", "1", "--code", "1").stderr.trim(), "Error: agent zz is not in the registry");
    assert.equal(guard("grant", "a", "--user", "x", "--code", "1").stderr.trim(), "Error: --user: a numeric Telegram id is expected");
    assert.equal(guard("grant", "a", "--code", "1").stderr.trim(), "Error: give at least one change: --user, --remove-user, --group or --remove-group");
    assert.equal(run("model-cli.mjs").stderr.trim(), "usage: node console-core/model-cli.mjs set <agent> <model>");
    const enforceEn = guard("enforce", "--kind", "bogus", "--id", "a");
    assert.equal(enforceEn.status, 3);
    assert.match(enforceEn.stderr, /^Ошибка: /, "enforce читает лаунчер — по-русски");

    writeLanguage(env, "ru");
    assert.match(guard("status").stdout, /^2FA НЕ включена: node console-core\/guard-cli\.mjs enroll\nclaude:a — 2FA не включена — не сверяется$/m);
    assert.match(guard("help").stdout, /^ {2}approve <агент> \[--code <код>\] +одобрить отложенное/m);
    assert.equal(guard("approve", "nobody").stderr.trim(), "Ошибка: нет агента nobody");
    assert.equal(run("model-cli.mjs").stderr.trim(), "usage: node console-core/model-cli.mjs set <агент> <модель>");

    writeLanguage(env, "en");
    enroll(env);
    const status = guard("status").stdout;
    assert.match(status, /^claude:a: NOT APPROVED \(the agent will not start\)$/m);
    assert.ok(status.includes(`    added to DMs: ${STRANGER}`), status);
    assert.match(status, /^claude-chats:a: empty \(nobody\)$/m);
    assert.match(guard("status", "--json").stdout, /\\u04/, "JSON — тексты ядра по-русски (экранированы в ASCII)");
  } finally { cleanup(); }
});

// --- изменение доступа с кодом (находки независимой проверки, 30.11.2026) -------------

const ids = (...list) => ({ dmPolicy: "allowlist", allowFrom: list, groups: { "-1": { requireMention: true, allowFrom: [OWNER] } } });
const OPERATIONS = {
  "добавить": (a) => withAllowedUser(a, "5"), "убрать": (a) => withoutAllowedUser(a, OWNER),
  "группа": (a) => withGroup(a, "-2"), "убрать группу": (a) => withoutGroup(a, "-1"),
};
const noNet = { fetchImpl: async () => ({ ok: true }) };

/** Всё, что обязано не измениться при отказе: список, одобрения, отложенное. */
function frozen(env) {
  const read = (path) => { try { return readFileSync(path, "utf8"); } catch { return null; } };
  const security = join(env.AGENT_CONSOLE_HOME, "security");
  const pending = join(security, "pending");
  return JSON.stringify([read(join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, "a", "access.json")), read(join(security, "approved.json")),
    existsSync(pending) ? readdirSync(pending).sort().map((name) => [name, read(join(pending, name))]) : []]);
}

function withCodes(run) {
  const { env, cleanup } = sandbox();
  const now = Date.now();
  const key = base32Decode(beginEnrollment(env, { ownerUserId: OWNER, now }).secret);
  confirmEnrollment(env, totp(key, now / 1000 - 30), now);
  return Promise.resolve(run({ env, now, code: totp(key, now / 1000) })).finally(cleanup);
}

// Состояния, в которых список правили в обход панели: верный код не одобряет и чужую правку.
const DIRTY = {
  "дописан человек": (env) => { writeAccess(env, "a", ids(OWNER, "2", STRANGER)); },
  "один убран, другой дописан": (env) => { writeAccess(env, "a", ids(OWNER, STRANGER)); },
  "файл не того вида": (env) => { writeAccess(env, "a", { ...ids(OWNER, "2"), allowFrom: OWNER }); },
  "одобрения нет": (env) => { rmSync(join(env.AGENT_CONSOLE_HOME, "security", "approved.json")); },
  "подпись подделана": (env) => {
    const path = join(env.AGENT_CONSOLE_HOME, "security", "approved.json");
    writeFileSync(path, readFileSync(path, "utf8").replaceAll(`"2"`, `"${STRANGER}"`));
  },
};

test("верный код меняет ровно то, о чём просили: результат = операция над одобренным", async () => {
  for (const [name, operation] of Object.entries(OPERATIONS)) {
    for (const pending of [false, true]) {
      await withCodes(async ({ env, now, code }) => {
        writeAccess(env, "a", ids(OWNER, "2"));
        approve(env, "a");
        if (pending) {
          writeAccess(env, "a", ids(OWNER, "2", STRANGER));
          await enforceAtLaunch("claude", "a", { env, ...noNet });
        }
        const before = getApproval(env, "claude", "a").projection;
        const expected = operation(structuredClone(before));
        changeAccessWithCode("claude", "a", code, operation, { env, now });
        const status = accessStatus("claude", "a", { env });
        assert.equal(status.state, "approved", name);
        assert.deepEqual([...status.approved.allowFrom].sort(), [...expected.allowFrom].sort(), name);
        assert.deepEqual(Object.keys(status.approved.groups).sort(), Object.keys(expected.groups).sort(), name);
        assert.ok(!JSON.stringify(status.approved).includes(STRANGER), `${name}: отложенное не одобрено`);
        assert.equal(Boolean(status.pending), pending, `${name}: отложенное не потеряно`);
      });
    }
  }
});

test("список изменён в обход панели — отказ даже с верным кодом, и код не потрачен", async () => {
  for (const [state, spoil] of Object.entries(DIRTY)) {
    for (const [name, operation] of Object.entries(OPERATIONS)) {
      await withCodes(({ env, now, code }) => {
        writeAccess(env, "a", ids(OWNER, "2"));
        approve(env, "a");
        spoil(env);
        const before = frozen(env);
        assert.throws(() => changeAccessWithCode("claude", "a", code, operation, { env, now }), /в обход панели/, `${state}: ${name}`);
        assert.throws(() => changeAccessApproved("claude", "a", operation, { env }), /в обход панели/, `панель, ${state}: ${name}`);
        assert.equal(frozen(env), before, `${state}: ${name}`);
        assert.equal(verifyCode(env, code, now).ok, true, "код цел");
      });
    }
  }
});

test("плохой код и выключенная 2FA не меняют ничего — ни добавление, ни удаление", async () => {
  for (const [name, operation] of Object.entries(OPERATIONS)) {
    await withCodes(async ({ env, now, code }) => {
      writeAccess(env, "a", ids(OWNER, "2"));
      approve(env, "a");
      const before = frozen(env);
      const refused = (value) => { assert.throws(() => changeAccessWithCode("claude", "a", value, operation, { env, now })); assert.equal(frozen(env), before, `${name}: «${value}»`); };
      for (const bad of ["000000", "", undefined]) refused(bad);
      assert.equal(verifyCode(env, code, now).ok, true);
      refused(code); // повтор
      for (let i = 0; i < 6; i++) refused("111111"); // и блокировка
    });
    const { env, cleanup } = sandbox();
    try {
      writeAccess(env, "a", ids(OWNER));
      const before = frozen(env);
      assert.throws(() => changeAccessWithCode("claude", "a", "000000", operation, { env }));
      assert.equal(frozen(env), before, `${name}: 2FA выключена`);
    } finally { cleanup(); }
  }
});

test("файл или одобрение сменились между расчётом и записью — отказ, чужое не подписано", async () => {
  const races = {
    "файл": (env) => writeAccess(env, "a", ids(OWNER, "2", STRANGER)),
    "одобрение": (env) => { const saved = ids(OWNER); writeApproval(env, "claude", "a", { ...getApproval(env, "claude", "a").projection, allowFrom: saved.allowFrom }, "гонка"); },
  };
  for (const [name, race] of Object.entries(races)) {
    await withCodes(({ env, now, code }) => {
      writeAccess(env, "a", ids(OWNER, "2"));
      approve(env, "a");
      let raced;
      const racing = (access) => { const next = withAllowedUser(access, "5"); race(env); raced = frozen(env); return next; };
      assert.throws(() => changeAccessWithCode("claude", "a", code, racing, { env, now }), /изменился/, name);
      assert.equal(frozen(env), raced, name);
      assert.ok(!getApproval(env, "claude", "a").projection.allowFrom.includes(STRANGER));
    });
  }
});

test("отложенное показывается разницей с нынешним одобрением, и прежний отпечаток больше не годится", async () => {
  await withCodes(async ({ env }) => {
    writeAccess(env, "a", ids(OWNER, "2"));
    approve(env, "a");
    writeAccess(env, "a", ids(OWNER, "2", STRANGER));
    await enforceAtLaunch("claude", "a", { env, ...noNet });
    const shown = approvalTarget("claude", "a", { env });
    changeAccessApproved("claude", "a", (access) => withoutAllowedUser(access, "2"), { env });
    const before = frozen(env);
    assert.throws(() => approveAccessVerified("claude", "a", { env, expect: shown.hash }), /изменился/);
    assert.throws(() => approveAccessVerified("claude", "a", { env }), /изменился/, "без отпечатка не одобряется ничего");
    assert.equal(frozen(env), before);
    const now = approvalTarget("claude", "a", { env });
    assert.ok(now.changes.some((line) => line.includes("2") && line.includes(STRANGER)), `возвращение убранного видно: ${now.changes}`);
    assert.deepEqual(accessStatus("claude", "a", { env }).pending.changes, now.changes, "везде одно описание");
  });
});

test("отпечаток не переносится на другого агента", async () => {
  await withCodes(({ env }) => {
    for (const id of ["a", "b"]) writeAccess(env, id, ids(OWNER));
    assert.notEqual(approvalTarget("claude", "a", { env }).hash, approvalTarget("claude", "b", { env }).hash);
  });
});

test("snapshot: после показа изменился список или набор агентов — отказ, ничего не одобрено", async () => {
  for (const change of [(env) => writeAccess(env, "a", ids(OWNER, STRANGER)), (env) => { const dir = join(env.AGENT_CONSOLE_SECRETARY_HOME, "new"); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "secretary.json"), JSON.stringify({ operatorChatId: STRANGER })); }]) {
    await withCodes(({ env, now, code }) => {
      writeAccess(env, "a", ids(OWNER));
      writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({ version: 1, projects: [], agents: [{ id: "a", engine: "claude" }] }));
      const shown = snapshotAll({ env, dryRun: true });
      assert.ok(shown.length > 0);
      change(env);
      assert.throws(() => snapshotAll({ env, code, now, expect: shown }), /изменился/);
      assert.equal(getApproval(env, "claude", "a"), null);
      assert.equal(verifyCode(env, code, now).ok, true, "код не потрачен");
    });
  }
});

test("grant, approve и snapshot не меняют файлы до кода; опасного правила в документации нет", () => {
  const cli = readFileSync(join(ROOT, "console-core", "guard-cli.mjs"), "utf8");
  assert.doesNotMatch(cli, /updateAccess|writeAccess|writeApproval|approveAccessVerified/);
  for (const call of ["changeManyWithCode(", "expect: target?.hash", "expect: preview"]) assert.ok(cli.includes(call), call);
  const panel = readFileSync(join(ROOT, "web-panel", "server-agents.mjs"), "utf8");
  assert.match(panel, /changeAccessApproved\(guardKind\(engine\), id, \(access\) =>/);
  // Правило упоминается один раз — чтобы его удалили.
  const docs = readdirSync(join(ROOT, "docs")).filter((name) => name.endsWith(".md")).map((name) => readFileSync(join(ROOT, "docs", name), "utf8")).join("\n");
  assert.equal(docs.match(/Bash\(node [^)"]*console-core/g)?.length, 1);
  assert.match(docs, /удалите его и перезапустите агентов Claude/);
});

// --- Откат не возвращает убранных (01.12.2026) ------------------------------------------

const noAlert = async () => ({ ok: true, json: async () => ({ ok: true }) });

/** Одобрить before, записать after, откатить: запуском, пробным запуском или «Вернуть одобренный». */
async function rollBack(how, before, after) {
  const { env, cleanup } = sandbox();
  try {
    enroll(env);
    writeAccess(env, "a", before);
    approve(env, "a");
    writeAccess(env, "a", after);
    let result;
    if (how === "revert") result = revertAccess("claude", "a", { env });
    else {
      const decision = await enforceAtLaunch("claude", "a", { env, dryRun: how === "dry", fetchImpl: noAlert });
      assert.equal(decision.start, true, decision.message);
      result = JSON.parse(decision.snapshot);
    }
    if (how !== "dry") {
      assert.deepEqual(readProjection("claude", "a", { env }).projection, result, "в файле — то же, что получил агент");
      assert.deepEqual(getApproval(env, "claude", "a").projection, result, "и в одобренном");
      const again = await enforceAtLaunch("claude", "a", { env, fetchImpl: noAlert });
      assert.deepEqual([again.state, JSON.parse(again.snapshot)], ["approved", result], "следующий запуск ничего не возвращает");
    }
    return result;
  } finally { cleanup(); }
}

const ANNA = "2002";
const rule = (allowFrom, requireMention = false) => ({ requireMention, allowFrom });

test("откат: дописанного убирает, убранного владельцем не возвращает — запуск, пробный запуск и «Вернуть»", async () => {
  const base = { dmPolicy: "allowlist", allowFrom: [OWNER, ANNA], groups: {} };
  const full = { ...base, mentionPatterns: [] };
  const cases = [
    ["человек", base, { ...base, allowFrom: [OWNER, STRANGER] }, { ...full, allowFrom: [OWNER] }],
    ["только дописали — одобренное целиком", base, { ...base, allowFrom: [OWNER, ANNA, STRANGER] }, full],
    ["личку выключили", base, { ...base, dmPolicy: "disabled", allowFrom: [OWNER, STRANGER] }, { ...full, dmPolicy: "disabled", allowFrom: [OWNER] }],
    ["группы", { ...base, groups: { "-1": rule([]), "-2": rule([ANNA, OWNER]) } }, { ...base, groups: { "-2": rule([OWNER, STRANGER], true), "-3": rule([]) } },
      { ...full, groups: { "-2": rule([OWNER], true) } }],
    ["открытую группу ограничили", { ...base, groups: { "-1": rule([]) } }, { ...base, allowFrom: [OWNER, ANNA, STRANGER], groups: { "-1": rule([OWNER]) } }, { ...full, groups: { "-1": rule([OWNER]) } }],
    ["закрытую группу открыли", { ...base, groups: { "-1": rule([OWNER]) } }, { ...base, groups: { "-1": rule([]) } }, { ...full, groups: { "-1": rule([OWNER]) } }],
    ["нет общих участников — группы нет, а не «все»", { ...base, groups: { "-1": rule([ANNA]) } }, { ...base, groups: { "-1": rule([STRANGER]) } }, full],
    ["обращения", { ...base, mentionPatterns: ["а", "б"] }, { ...base, mentionPatterns: ["б", ".*"] }, { ...full, mentionPatterns: ["б"] }],
  ];
  for (const [name, before, after, expected] of cases) {
    for (const how of ["launch", "dry", "revert"]) assert.deepEqual(await rollBack(how, before, after), expected, `${name}: ${how}`);
  }
});

test("откат: нечитаемая часть файла — не «всех убрали», а читаемая рядом с ней сужает", async () => {
  const before = { dmPolicy: "allowlist", allowFrom: [OWNER, ANNA], groups: { "-1": rule([OWNER]) } };
  const approved = { ...before, mentionPatterns: [] };
  const cases = [
    [{ ...before, allowFrom: `${OWNER} ${STRANGER}` }, approved],
    [{ ...before, dmPolicy: "open" }, approved],
    [{ ...before, groups: "x" }, approved],
    [{ ...before, groups: { "-1": { requireMention: 0, allowFrom: "x" } } }, approved],
    [{ ...before, mentionPatterns: "x" }, approved],
    [{ ...before, allowFrom: [OWNER], mentionPatterns: "x" }, { ...approved, allowFrom: [OWNER] }],
    [{ ...before, allowFrom: `${OWNER}`, groups: {} }, { ...approved, groups: {} }],
  ];
  for (const [after, expected] of cases) {
    for (const how of ["launch", "revert"]) assert.deepEqual(await rollBack(how, before, after), expected, `${JSON.stringify(after)}: ${how}`);
  }
});

test("откат профилей чатов: снятый full не возвращается, дописанный не остаётся", async () => {
  const { env, cleanup } = sandbox();
  try {
    enroll(env);
    const file = join(env.AGENT_CONSOLE_HOME, "agents", "a", "chats.json");
    mkdirSync(dirname(file), { recursive: true });
    const write = (...keys) => writeFileSync(file, JSON.stringify({ chats: Object.fromEntries(keys.map((key) => [key, { profile: "full" }])) }));
    write("grp-1", "grp-2");
    writeApproval(env, "claude-chats", "a", readProjection("claude-chats", "a", { env }).projection, "test");
    write("grp-1", "grp-3");
    const decision = await enforceAtLaunch("claude-chats", "a", { env, fetchImpl: noAlert });
    assert.deepEqual([decision.state, JSON.parse(decision.snapshot)], ["drift", { full: ["grp-1"] }]);
    assert.deepEqual(getApproval(env, "claude-chats", "a").projection, { full: ["grp-1"] });
  } finally { cleanup(); }
});

test("откат: случайные списки — результат никогда не шире ни одобренного, ни файла", async () => {
  // Свой генератор: случай повторяется при каждом запуске.
  let seed = 20261201;
  const pick = (list) => { seed = (seed * 1103515245 + 12345) % 2147483648; return list[Math.floor((seed / 2147483648) * list.length)]; };
  const some = (list) => list.filter(() => pick([true, false]));
  const people = [OWNER, ANNA, STRANGER];
  const random = () => ({
    dmPolicy: pick(["disabled", "allowlist", "pairing"]), allowFrom: some(people),
    groups: Object.fromEntries(some(["-1", "-2"]).map((id) => [id, rule(some(people), pick([true, false]))])), mentionPatterns: some(["а", "б"]),
  });
  // Кого пустит плагин — независимо от сравнения в guard.mjs.
  const admitted = (access) => {
    const out = [];
    for (const who of people) {
      if (access.dmPolicy !== "disabled" && access.allowFrom.includes(who)) out.push(`dm:${who}`);
      for (const [id, group] of Object.entries(access.groups)) {
        if (group.allowFrom.length && !group.allowFrom.includes(who)) continue;
        out.push(`${id}:${who}:mention`);
        if (!group.requireMention) out.push(`${id}:${who}:any`);
      }
    }
    return [...out, ...access.mentionPatterns];
  };
  let drifts = 0;
  for (let i = 0; i < 60; i++) {
    const [before, after] = [random(), random()];
    const result = await rollBack("launch", before, after);
    for (const right of admitted(result)) {
      assert.ok(admitted(before).includes(right), `${right} нет в одобренном: ${JSON.stringify({ before, after, result })}`);
      assert.ok(admitted(after).includes(right), `${right} нет в файле: ${JSON.stringify({ before, after, result })}`);
    }
    if (JSON.stringify(result) !== JSON.stringify(before)) drifts++;
  }
  assert.ok(drifts > 20, `содержательных случаев: ${drifts}`);
});

test("окружение машины не участвует: ни в тесте, ни в дочерних процессах нет TELEGRAM_* и AGENT_*", () => {
  assert.deepEqual(Object.keys(process.env).filter((name) => AGENT_ENV.test(name)), []);
  const { env, cleanup } = sandbox();
  try {
    const child = spawnSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(Object.keys(process.env)))"], { windowsHide: true, env: { ...process.env, ...env }, encoding: "utf8" });
    const leaked = JSON.parse(child.stdout).filter((name) => AGENT_ENV.test(name) && !(name in env));
    assert.deepEqual(leaked, [], "дочерний процесс получает только окружение песочницы");
  } finally { cleanup(); }
});
