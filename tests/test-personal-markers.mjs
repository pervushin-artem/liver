// В репозитории — файлах, описаниях коммитов и картинках — нет данных конкретного человека.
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
// Проверка идёт по `git ls-files`, то есть ровно по тому, что уедет в чужую копию. Общими шаблонами —
// и описания, авторы коммитов: они уезжают вместе с файлами, а убрать их из main уже нельзя.
// Проверяются коммиты, которые есть в этой копии; вся история — в прогоне Linux (checks.yml).
// Картинка не несёт скрытых данных вовсе (tests/helpers/image-metadata.mjs): место съёмки или
// автора шаблоном не узнать.
// Найденное значение не печатается — только файл или коммит, строка и вид находки.
//
// Исключения — tests/personal-markers.allow (путь на строку, с объяснением в коммите).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { hiddenData } from "./helpers/image-metadata.mjs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Безличные имена, которые законно стоят в путях примеров и тестов.
const PLACEHOLDER_USERS = new Set(["x", "user", "username", "name", "you", "public", "default", "<user>", "<имя>", "имя", "test", "runneradmin", "me"]);
const SAFE_MAIL = /@(example\.(com|org|net)|users\.noreply\.github\.com|noreply\.anthropic\.com|anthropic\.com)$|^support@github\.com$/i; // последний — подпись Dependabot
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

/**
 * Описания, которые уже не исправить (они в main), — полный sha → почему находка не данные человека. Запись, на
 * которой больше ничего не находится, — ошибка.
 */
const KNOWN_COMMITS = new Map(Object.entries({}));

/** Кто сделал коммит: автор, коммитер и подписи описания («Co-authored-by:», «Signed-off-by:» и другие «…-by:»). */
const SIGNED = /^[\w-]+-by:/i;
const MAIL = /[^\s<>"]+@[^\s<>"]+/g;

/**
 * Находки в коммите. Почта того, кто его сделал, — не находка: человек публикует её сам, и чужой запрос на слияние
 * краснел бы всегда. Личные маркеры владельца (owner) почту там проверяют: свою настоящую он выдал бы случайно.
 * Остальное в этих строках и всё описание — общими шаблонами.
 */
export function commitFindings(text, owner = []) {
  return text.split("\n").flatMap((line, index) => {
    const signed = index < 2 || SIGNED.test(line);
    const hits = findMarkers(signed ? line.replace(MAIL, "") : line);
    if (signed) hits.push(...findMarkers((line.match(MAIL) ?? []).filter((mail) => !SAFE_MAIL.test(mail)).join(" "), owner));
    return hits.map(({ marker }) => ({ line: index + 1, marker }));
  });
}

/** Коммиты этой копии репозитория: [{ id, text }] — авторы и описание. */
function commits() {
  const out = execFileSync("git", ["-C", root, "log", "--format=%H%n%an <%ae>%n%cn <%ce>%n%B%x00", "HEAD"], { windowsHide: true, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return out.split("\0").map((entry) => entry.trim()).filter(Boolean).map((entry) => ({ id: entry.slice(0, entry.indexOf("\n")), text: entry.slice(entry.indexOf("\n") + 1) }));
}

test("в описаниях и авторах коммитов нет личных данных", () => {
  const all = commits();
  assert.ok(all.length > 0 && all.every(({ text }) => /<[^>]*@[^>]*>/.test(text.split("\n")[0])), "коммиты прочитаны");
  const owner = loadOwnerMarkers();
  const found = all.map(({ id, text }) => ({ id, hits: commitFindings(text, owner) })).filter(({ hits }) => hits.length);
  const problems = found.filter(({ id }) => !KNOWN_COMMITS.has(id)).flatMap(({ id, hits }) => hits.map((hit) => `коммит ${id}, ${hit.line > 2 ? `строка ${hit.line - 2} описания` : "автор"} — ${hit.marker}`));
  assert.deepEqual(problems, [], `найдены личные данные, исправить до отправки в main (git commit --amend, git rebase):\n${problems.join("\n")}`);
  const here = new Set(all.map(({ id }) => id));
  assert.deepEqual([...KNOWN_COMMITS.keys()].filter((id) => here.has(id) && !found.some((commit) => commit.id === id)), [], "исключение больше не нужно");
  assert.ok([...KNOWN_COMMITS].every(([id, why]) => /^[0-9a-f]{40}$/.test(id) && why.trim()), "исключение — полный sha и причина");
});

test("почта автора и подписей — не находка, в описании — находка; свою настоящую почту владелец не выдаст", () => {
  const mail = `${"ivan.petrov"}@${"mail"}.ru`;
  const commit = (...lines) => [`Иван <${mail}>`, `${mail} <${mail}>`, "fix: правка", "", ...lines].join("\n");
  assert.deepEqual(commitFindings(commit(`Co-authored-by: Иван <${mail}>`, `Signed-off-by: Иван <${mail}>`, `Reviewed-by: ${mail}`)), []);
  assert.deepEqual(commitFindings(commit(`написать на ${mail}`)), [{ line: 5, marker: "почтовый адрес" }]);
  assert.deepEqual(commitFindings(commit(`Signed-off-by: C:\\Users\\${"Ivan"}\\x <${mail}>`)), [{ line: 5, marker: "путь профиля с настоящим именем" }]);
  const owner = [{ name: "личный маркер №1", test: (line) => line.includes("petrov") }];
  assert.deepEqual(commitFindings(commit(`Co-authored-by: petrov <${mail}>`), owner).map(({ line }) => line), [1, 2, 5]);
  assert.deepEqual(commitFindings("petrov <1+petrov@users.noreply.github.com>\npetrov <noreply@github.com>\nfix", owner), [], "служебный адрес GitHub — не почта человека");
});

const IMAGE = /\.(png|apng|ico|jpe?g|jfif|webp|gif|bmp|tiff?|avif|hei[cf]|psd|icns|jxl)$/i;

test("картинки — без скрытых данных: EXIF, XMP, IPTC, текстовых блоков и комментариев", () => {
  const problems = [];
  for (const file of trackedFiles().filter((name) => IMAGE.test(name))) {
    const found = hiddenData(readFileSync(join(root, file)));
    if (!found) problems.push(`${file} — формат, в котором скрытые данные не проверить: сохранить в PNG`);
    else if (found.length) problems.push(`${file} — ${found.join(", ")}: пересохранить без метаданных`);
  }
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("скрытые данные видны в каждом формате; картинка без них чиста, незнакомый формат — не «чисто»", () => {
  const u32 = (n, le) => { const b = Buffer.alloc(4); if (le) b.writeUInt32LE(n); else b.writeUInt32BE(n); return b; };
  const chunk = (type, data = "") => Buffer.concat([u32(Buffer.byteLength(data)), Buffer.from(type + data, "latin1"), u32(0)]);
  const png = (...extra) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), chunk("IHDR", "x".repeat(13)), ...extra, chunk("IDAT", "tEXt"), chunk("IEND")]);
  assert.deepEqual(hiddenData(png()), []);
  for (const type of ["tEXt", "zTXt", "iTXt", "eXIf", "tIME"]) assert.equal(hiddenData(png(chunk(type, "data"))).length, 1, type);
  assert.deepEqual(hiddenData(Buffer.concat([png(), Buffer.from("хвост")])), ["данные после конца картинки"]);

  const part = (marker, data) => { const b = Buffer.from(data, "latin1"); return Buffer.concat([Buffer.from([0xff, marker, (b.length + 2) >> 8, (b.length + 2) & 255]), b]); };
  const jpeg = (...parts) => Buffer.concat([Buffer.from([0xff, 0xd8]), part(0xe0, "JFIF\0"), ...parts, part(0xda, "x"), Buffer.from([1, 2, 0xff, 0xd9])]);
  assert.deepEqual(hiddenData(jpeg()), []);
  assert.deepEqual(hiddenData(jpeg(part(0xe1, "Exif\0\0"), part(0xe1, "http://ns.adobe.com/xap/1.0/"), part(0xed, "Photoshop"), part(0xfe, "x"))), ["EXIF", "XMP", "IPTC", "комментарий JPEG"]);

  const riff = (type, data) => Buffer.concat([Buffer.from(type), u32(data.length, true), Buffer.from(data), Buffer.alloc(data.length % 2)]);
  const webp = (...parts) => Buffer.concat([Buffer.from("RIFF"), u32(0), Buffer.from("WEBP"), riff("VP8X", "abc"), ...parts]);
  assert.deepEqual(hiddenData(webp()), []);
  assert.deepEqual(hiddenData(webp(riff("EXIF", "abc"), riff("XMP ", "ab"))), ["EXIF", "XMP"]);

  const frame = Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0]);
  const gif = (...parts) => Buffer.concat([Buffer.from("GIF89a"), Buffer.from([1, 0, 1, 0, 0x80, 0, 0]), Buffer.alloc(6), ...parts, frame, Buffer.from([0x3b])]);
  assert.deepEqual(hiddenData(gif()), []);
  assert.deepEqual(hiddenData(gif(frame, Buffer.from([0x21, 0xfe, 2, 65, 66, 0]))), ["комментарий GIF"]);

  const ico = (image) => Buffer.concat([Buffer.from([0, 0, 1, 0, 1, 0]), Buffer.alloc(8), u32(image.length, true), u32(22, true), image]);
  assert.deepEqual(hiddenData(ico(png())), []);
  assert.deepEqual(hiddenData(ico(png(chunk("tEXt", "x")))), ["текст PNG"]);
  assert.equal(hiddenData(Buffer.from("II*\0")), null);
});

test("список исключений пуст или указывает на существующие файлы", () => {
  const files = new Set(trackedFiles());
  for (const path of allowList()) assert.ok(files.has(path), `исключение на несуществующий файл: ${path}`);
});
