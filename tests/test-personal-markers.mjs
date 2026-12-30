// В отслеживаемых файлах репозитория нет данных конкретного человека.
//
// Репозиторий панели общий: его можно отдать кому угодно или открыть всем, и у
// каждого владельца свой реестр агентов вне репозитория (~/.agent-console). Имя
// владельца, его Telegram id и username, пути его профиля, адреса его серверов,
// токены — это данные, а не код. Попав в репозиторий, они расходятся по всем копиям
// и остаются в истории.
//
// Две проверки:
// 1. ОБЩИЕ шаблоны — классы, которые не бывают кодом ни у кого: токен бота, секрет
//    TOTP, ключ API, публичный IP-адрес, почтовый адрес, путь профиля с настоящим
//    именем.
// 2. ЛИЧНЫЕ маркеры владельца этой машины — из файла ВНЕ репозитория
//    (%AGENT_CONSOLE_HOME%\personal-markers.txt): свои id, имена, названия
//    проектов. В самом репозитории личных маркеров нет и быть не должно: тест,
//    который хранит их сам, сам становится утечкой.
//
// Проверка идёт по `git ls-files`, то есть ровно по тому, что уедет в чужую копию.
// Найденное значение не печатается — только файл, строка и вид находки.
//
// Исключения — tests/personal-markers.allow (путь на строку, с объяснением в коммите).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Безличные имена, которые законно стоят в путях примеров и тестов.
const PLACEHOLDER_USERS = new Set(["x", "user", "username", "name", "you", "public", "default", "<user>", "<имя>", "имя", "test", "runneradmin", "me"]);
const SAFE_MAIL = /@(example\.(com|org|net)|users\.noreply\.github\.com|noreply\.anthropic\.com|anthropic\.com)$/i;
const PLACEHOLDER_MAIL = /^(user|name|you|someone|owner|bot|test|noreply|no-reply)@/i;

function isPublicIp(octets) {
  if (octets.some((n) => n > 255)) return false;
  const [a, b] = octets;
  const special = a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  const documentation = (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19 || b === 51)) || (a === 203 && b === 0);
  // Номер версии вида 1.2.3.4 — тоже четыре числа; у адресов наружу первый октет не однозначный.
  return !special && !documentation && a >= 11;
}

/** Общие шаблоны: класс находки и проверка строки. */
export const GENERIC = [
  // Фейки тестов (AAAA… из одной буквы) — не токен: у настоящего секрета много разных знаков.
  { name: "токен Telegram-бота", test: (l) => [...l.matchAll(/\b\d{8,10}:(AA[A-Za-z0-9_-]{33})\b/g)].some((m) => new Set(m[1]).size > 6) },
  { name: "секрет TOTP", test: (l) => /otpauth:\/\/[^\s"'`]*secret=[A-Z2-7]{16,}/i.test(l) },
  { name: "ключ API", test: (l) => /\b(sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{32,}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/.test(l) },
  { name: "публичный IP-адрес", test: (l) => [...l.matchAll(/(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d.])/g)].some((m) => isPublicIp(m.slice(1, 5).map(Number))) },
  { name: "почтовый адрес", test: (l) => [...l.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g)].some((m) => !SAFE_MAIL.test(m[0]) && !PLACEHOLDER_MAIL.test(m[0])) },
  {
    name: "путь профиля с настоящим именем",
    test: (l) => [...l.matchAll(/(?:\b[a-z]:|(?<![\w.])\/[a-z])[\\/]+users[\\/]+([^\\/\s"'`)\]]+)/gi)].some((m) => { const u = m[1].replace(/[.,;:!?]+$/, ""); return !PLACEHOLDER_USERS.has(u.toLowerCase()) && !/^[%$<{]/.test(u); }),
  },
];

/** Личные маркеры владельца этой машины: строка — текст (без учёта регистра) или «re:шаблон». */
export function loadOwnerMarkers(env = process.env) {
  const home = env.AGENT_CONSOLE_HOME || join(env.USERPROFILE || homedir(), ".agent-console");
  const path = join(home, "personal-markers.txt");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l, i) => {
    const re = l.startsWith("re:") ? new RegExp(l.slice(3), "i") : new RegExp(l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    return { name: `личный маркер №${i + 1}`, test: (line) => re.test(line) };
  });
}

function trackedFiles() {
  const out = execFileSync("git", ["-C", root, "ls-files", "-z"], { windowsHide: true, encoding: "utf8" });
  return out.split("\0").filter(Boolean);
}

function allowList() {
  const path = join(root, "tests", "personal-markers.allow");
  if (!existsSync(path)) return new Set();
  return new Set(readFileSync(path, "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")));
}

/** Находки в тексте: [{ line, marker }]. Значение не возвращается. */
export function findMarkers(text, markers = GENERIC) {
  const hits = [];
  text.split(/\r?\n/).forEach((line, index) => {
    for (const marker of markers) if (marker.test(line)) hits.push({ line: index + 1, marker: marker.name });
  });
  return hits;
}

test("общие шаблоны ловят свой класс и не ловят соседний (иначе зелёный ничего не значит)", () => {
  const kinds = (text) => findMarkers(text).map((h) => h.marker);
  // Образцы выдуманные и собраны из частей, чтобы файл не находил сам себя.
  assert.deepEqual(kinds(`TOKEN=${"1234567890"}:AA${"Zx9Kq7Lm2Rt".repeat(3)}`), ["токен Telegram-бота"]);
  assert.deepEqual(kinds("TOKEN=123456:TEST_TOKEN_NOT_REAL_000000 и 123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"), [], "фейковые токены тестов — не находка");
  assert.deepEqual(kinds(`otpauth://totp/x?secret=${"JBSWY3DPEHPK3PXP"}`), ["секрет TOTP"]);
  assert.deepEqual(kinds(`ключ ${"sk-ant-"}${"a".repeat(30)}`), ["ключ API"]);
  assert.deepEqual(kinds(`сервер ${[93, 184, 12, 7].join(".")}`), ["публичный IP-адрес"]);
  assert.deepEqual(kinds("http://127.0.0.1:8080, 192.168.1.10, 10.0.0.1, версия 1.2.3.4, 203.0.113.5"), [], "петля, частные сети, версии, документационные — не находка");
  assert.deepEqual(kinds(`пишите на ${"ivan.petrov"}@${"mail"}.ru`), ["почтовый адрес"]);
  assert.deepEqual(kinds("Co-Authored-By: x <noreply@anthropic.com>, a@example.com, user@host.ru"), []);
  assert.deepEqual(kinds(`C:\\Users\\${"Ivan"}\\Desktop`), ["путь профиля с настоящим именем"]);
  assert.deepEqual(kinds(`/c/Users/${"ivan"}/x`), ["путь профиля с настоящим именем"]);
  assert.deepEqual(kinds("C:\\Users\\x\\Desktop, %USERPROFILE%, C:\\Users\\<user>\\.agent-console, C:\\Users\\$env:USERNAME, //c/Users/x."), []);
});

test("личные маркеры читаются из файла вне репозитория и ловят текст без учёта регистра", () => {
  const dir = mkdtempSync(join(tmpdir(), "markers-"));
  try {
    writeFileSync(join(dir, "personal-markers.txt"), "# комментарий\nАльфа Проект\nre:\\bid\\d{3}\\b\n");
    const markers = loadOwnerMarkers({ AGENT_CONSOLE_HOME: dir });
    assert.equal(markers.length, 2);
    assert.equal(findMarkers("тут альфа проект", markers).length, 1);
    assert.equal(findMarkers("код id123 вот", markers).length, 1);
    assert.equal(findMarkers("ничего личного", markers).length, 0);
    assert.deepEqual(loadOwnerMarkers({ AGENT_CONSOLE_HOME: join(dir, "нет") }), [], "нет файла — нет маркеров");
  } finally { removeTestDir(dir); }
});

test("в отслеживаемых файлах нет личных данных", () => {
  const allowed = allowList();
  const markers = [...GENERIC, ...loadOwnerMarkers()];
  const problems = [];
  for (const file of trackedFiles()) {
    if (allowed.has(file)) continue;
    for (const hit of findMarkers(file, markers)) problems.push(`${file} (имя файла) — ${hit.marker}`);
    const buffer = readFileSync(join(root, file));
    if (buffer.includes(0)) continue;               // двоичный файл
    for (const hit of findMarkers(buffer.toString("utf8"), markers)) problems.push(`${file}:${hit.line} — ${hit.marker}`);
  }
  assert.deepEqual(problems, [], `найдены личные данные:\n${problems.join("\n")}`);
});

test("список исключений пуст или указывает на существующие файлы", () => {
  const files = new Set(trackedFiles());
  for (const path of allowList()) assert.ok(files.has(path), `исключение на несуществующий файл: ${path}`);
});
