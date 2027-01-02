// Переводы интерфейса (docs/ПЕРЕВОДЫ.md). Держит три вещи:
// 1. в коде интерфейса нет ни одной фразы мимо словаря — строковые литералы файлов
//    из UI_FILES не содержат кириллицы (комментарии разработчика — можно);
// 2. каждый ключ, который код спрашивает у t(), есть в словаре;
// 3. каждый язык переводит ВСЕ ключи, с теми же подстановками и всеми формами числа.
// Новая кнопка без перевода или с фразой прямо в коде краснит этот тест.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { availableLanguages, createTranslator, loadMessages, placeholders } from "../console-core/i18n.mjs";
import { pageScripts } from "./helpers/page-scripts.mjs";
import { SERVER_FILES } from "./helpers/server-source.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8").replace(/^﻿/, "");

/** Файлы, в которых весь видимый текст — только через словарь. */
export const UI_FILES = [
  // Скрипты страницы — из web-panel/public/index.html: новый файл страницы проверяется сам.
  ...pageScripts().map((name) => `web-panel/public/${name}`),
  // Сервер панели — корень и его модули server-*.mjs.
  ...SERVER_FILES.map((name) => `web-panel/${name}`),
  "web-panel/restart.mjs",
  "web-panel/open-panel.mjs",
  "desktop/main.mjs",
  "desktop/tray-menu.mjs",
  "desktop/panel-link.mjs",
  "shell/answers.mjs",
  "install/install-desktop.mjs",
  "install/install.mjs",
  "install/setup.mjs",
  "install/autostart.mjs",
  "console-core/i18n.mjs",
  "console-core/update.mjs",
  "console-core/timers.mjs",
  // Модули таймеров (корень — console-core/timers.mjs).
  "console-core/timers-text.mjs",
  "console-core/timers-base.mjs",
  "console-core/timers-store.mjs",
  "console-core/timers-presence.mjs",
  "console-core/timers-schedule.mjs",
  "console-core/timers-events.mjs",
  "console-core/timers-ops.mjs",
  "console-core/timers-day.mjs",
  "console-core/timers-console.mjs",
  "console-core/timers-prompt.mjs",
  "console-core/timers-fire.mjs",
  "console-core/schedule-text.mjs",
  "console-core/guard.mjs",
  "console-core/config.mjs",
  "console-core/provision.mjs",
  "console-core/access.mjs",
  "console-core/ids.mjs",
  "console-core/codex-token.mjs",
  "console-core/envfile.mjs",
  "console-core/supervisor.mjs",
  "console-core/accounts.mjs",
  "console-core/usage.mjs",
  "console-core/agent-status.mjs",
  "console-core/guard-cli.mjs",
  "console-core/model-cli.mjs",
  "console-core/migrate-codex.mjs",
  "console-core/usage-report.mjs",
  "console-core/service-text.mjs",
  "console-core/usage-limit.mjs",
  "console-core/activity-feed.mjs",
  "console-core/agent-history.mjs",
  "console-core/computer-lease.mjs",
  "console-core/computer-lease-file.mjs",
  "console-core/computer-status.mjs",
  "console-core/liver-actions.mjs",
  "console-core/liver-ask.mjs",
  "console-core/liver-jobs.mjs",
  "web-panel/liver-job.mjs",
  "web-panel/panel-session.mjs",
];
const HTML_FILES = ["web-panel/public/index.html"];
const CYRILLIC = /[А-Яа-яЁё]/;

/**
 * Строковые литералы JS-исходника без комментариев: обычные строки и текстовые
 * части шаблонов (выражения ${…} разбираются как код). Регулярные выражения
 * пропускаются — в них кириллица бывает законно (разбор ответа CLI).
 */
export function stringLiterals(src) {
  const out = [];
  let i = 0;
  let lastSignificant = "";
  const stack = [];   // глубина фигурных скобок внутри ${…} каждого открытого шаблона
  const regexAllowed = () => !lastSignificant || /[(,=:[!&|?{};+\-*%<>~^]$/.test(lastSignificant) || /\b(return|typeof|case|in|of|delete|void|throw|new|else|do)$/.test(lastSignificant);
  function readTemplate() {
    // i стоит после открывающей ` или после закрывающей } выражения
    let text = "";
    while (i < src.length) {
      const c = src[i];
      if (c === "\\") { text += src.slice(i, i + 2); i += 2; continue; }
      if (c === "`") { i++; out.push(text); lastSignificant = "`"; return; }
      if (c === "$" && src[i + 1] === "{") { out.push(text); i += 2; stack.push(0); lastSignificant = "{"; return; }
      text += c; i++;
    }
  }
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === "/" && next === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && next === "*") { const end = src.indexOf("*/", i + 2); i = end < 0 ? src.length : end + 2; continue; }
    if (c === "'" || c === '"') {
      let j = i + 1; let text = "";
      while (j < src.length && src[j] !== c) { if (src[j] === "\\") { text += src.slice(j, j + 2); j += 2; continue; } if (src[j] === "\n") break; text += src[j]; j++; }
      out.push(text); i = j + 1; lastSignificant = c; continue;
    }
    if (c === "`") { i++; readTemplate(); continue; }
    if (stack.length) {
      if (c === "{") stack[stack.length - 1]++;
      if (c === "}") {
        if (stack[stack.length - 1] === 0) { stack.pop(); i++; readTemplate(); continue; }
        stack[stack.length - 1]--;
      }
    }
    if (c === "/" && regexAllowed()) {
      let j = i + 1; let inClass = false;
      while (j < src.length && src[j] !== "\n") {
        if (src[j] === "\\") { j += 2; continue; }
        if (src[j] === "[") inClass = true;
        else if (src[j] === "]") inClass = false;
        else if (src[j] === "/" && !inClass) break;
        j++;
      }
      i = j + 1;
      while (/[a-z]/.test(src[i] ?? "")) i++;
      lastSignificant = "/"; continue;
    }
    if (!/\s/.test(c)) {
      if (/[A-Za-z0-9_$]/.test(c)) {
        let j = i; while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j++;
        lastSignificant = src.slice(i, j); i = j; continue;
      }
      lastSignificant = c;
    }
    i++;
  }
  return out;
}

test("разбор литералов: строки, шаблоны, комментарии, регулярные выражения", () => {
  const lits = stringLiterals("// коммент\nconst a = 'x'; /* блок */ const b = `t ${c ? \"in\" : `n${d}m`} e`; const r = /агент/g; const q = 4 / 2 / 1;");
  assert.deepEqual(lits, ["x", "t ", "in", "n", "m", " e"]);
});

for (const rel of UI_FILES) {
  test(`${rel}: видимый текст только через словарь`, () => {
    const found = stringLiterals(read(rel)).filter((s) => CYRILLIC.test(s));
    assert.deepEqual(found, [], `фразы мимо словаря — вынесите их в locales/: ${found.slice(0, 5).join(" | ")}`);
  });
}

for (const rel of HTML_FILES) {
  test(`${rel}: текст разметки только через data-i18n`, () => {
    const html = read(rel).replace(/<!--[\s\S]*?-->/g, "");
    const found = html.split("\n").filter((line) => CYRILLIC.test(line));
    assert.deepEqual(found, [], "текст в разметке — замените атрибутом data-i18n");
  });
}

const languages = availableLanguages();
const base = loadMessages("ru");

test("словари: есть русский и английский, у каждого имя на самом языке", () => {
  const ids = languages.map((l) => l.id);
  assert.ok(ids.includes("ru") && ids.includes("en"), ids.join(","));
  for (const l of languages) assert.ok(l.name && l.name !== l.id, `${l.id}: нет language.self`);
});

for (const { id } of languages) {
  test(`словарь ${id}: все ключи, те же подстановки, все формы числа`, () => {
    const messages = loadMessages(id);
    const missing = Object.keys(base).filter((k) => !(k in messages));
    const extra = Object.keys(messages).filter((k) => !(k in base));
    assert.deepEqual(missing, [], `${id}: не переведено`);
    assert.deepEqual(extra, [], `${id}: ключи, которых нет в русском словаре`);
    const categories = new Intl.PluralRules(id).resolvedOptions().pluralCategories;
    for (const [key, value] of Object.entries(messages)) {
      assert.deepEqual(placeholders(value), placeholders(base[key]), `${id}: ${key} — подстановки не совпадают`);
      if (value && typeof value === "object") {
        for (const form of categories) assert.ok(typeof value[form] === "string", `${id}: ${key} — нет формы ${form}`);
      } else assert.equal(typeof value, "string", `${id}: ${key}`);
    }
  });
}

/** Ключи, которые код спрашивает буквально: t("…"), tr("…"), data-i18n="…". */
function usedKeys() {
  const keys = new Map();
  for (const rel of [...UI_FILES, ...HTML_FILES]) {
    const src = read(rel);
    for (const m of src.matchAll(/\b(?:t|tr)\(\s*["']([a-z0-9_.-]+)["']/g)) keys.set(m[1], rel);
    for (const m of src.matchAll(/data-i18n(?:-[a-z-]+)?="([a-z0-9_.-]+)"/g)) keys.set(m[1], rel);
    for (const m of src.matchAll(/["'](?:i18n|tkey):([a-z0-9_.-]+)["']/g)) keys.set(m[1], rel);
  }
  return keys;
}

// Обратная сторона, пока для словаря обновления: ключ, которого код не спрашивает, —
// мёртвый перевод (так жили update.button, update.version и update.available). Все ключи update.json
// спрашиваются буквально, без собранных на ходу имён.
function codeFiles(dir = root, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", ".git", ".claude", "locales", "tests", "runtime", "dist", "site", "docs"].includes(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) codeFiles(full, out);
    else if (/\.(mjs|cjs|js|ps1|html)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test("словарь обновления: каждый ключ кто-то спрашивает", () => {
  const code = codeFiles().map((file) => readFileSync(file, "utf8")).join("\n");
  const keys = Object.keys(JSON.parse(read("locales/ru/update.json"))).filter((key) => !key.startsWith("_"));
  assert.deepEqual(keys.filter((key) => !["\"", "'"].some((q) => code.includes(`${q}${key}${q}`))), []);
});

test("каждый ключ из кода есть в словаре", () => {
  const missing = [...usedKeys()].filter(([key]) => !(key in base)).map(([key, rel]) => `${key} (${rel})`);
  assert.deepEqual(missing, []);
});

test("переводчик: подстановки, формы числа, запасной язык, неизвестный ключ", () => {
  const t = createTranslator({ hi: "Привет, {name}", n: { one: "{count} агент", few: "{count} агента", many: "{count} агентов", other: "{count} агента" } }, "ru", { only: "fallback" });
  assert.equal(t("hi", { name: "Аня" }), "Привет, Аня");
  assert.equal(t("n", { count: 1 }), "1 агент");
  assert.equal(t("n", { count: 3 }), "3 агента");
  assert.equal(t("n", { count: 11 }), "11 агентов");
  assert.equal(t("only"), "fallback");
  assert.equal(t("nope"), "nope");
});

// Ошибка ядра ключом словаря внутри другой фразы ({ error: { key, params } }) — на языке
// переводчика, а не готовым текстом на языке того, кто её поймал.
test("переводчик: вложенная фраза ключом — на том же языке, глубина ограничена", () => {
  const t = createTranslator({ outer: "Не читается: {error}", inner: "негодный id {id}", deep: "[{x}]" }, "ru", { only: "fallback {n}" });
  assert.equal(t("outer", { error: { key: "inner", params: { id: "a/b" } } }), "Не читается: негодный id a/b");
  assert.equal(t("outer", { error: { key: "only", params: { n: 1 } } }), "Не читается: fallback 1", "запасной язык — и во вложенной");
  assert.equal(t("outer", { error: "как есть" }), "Не читается: как есть", "строка — без изменений");
  assert.equal(t("outer", { error: { key: "other.lib.error", params: {}, text: "socket closed" } }), "Не читается: socket closed", "ключа нет в словаре — текст ошибки, а не ключ");
  assert.equal(t("outer", { error: { key: "other.lib.error" } }), "Не читается: other.lib.error", "нет и текста — ключ");
  const loop = { key: "deep", params: {} };
  loop.params.x = loop;
  assert.equal(t("deep", { x: loop }), "[[[[deep]]]]", "петля в данных не зацикливает перевод");
  const params = { error: { key: "inner", params: { id: "x" } } };
  t("outer", params);
  assert.deepEqual(params, { error: { key: "inner", params: { id: "x" } } }, "параметры вызывающего не меняются");
});

test("расписание таймера: русский словарь говорит то же, что консоль, английский — по-английски", async () => {
  const { describeSchedule } = await import("../console-core/timers.mjs");
  const { translator } = await import("../console-core/i18n.mjs");
  const cases = [1, 5, 60, 90, 120, 1440, 2880].map((m) => ({ kind: "interval", everyMinutes: m }));
  cases.push({ kind: "cron", expression: "0 9 * * 1-5", timeZone: "Europe/Moscow" });
  for (const s of cases) assert.equal(describeSchedule(s, translator("ru")), describeSchedule(s), JSON.stringify(s));
  const en = translator("en");
  assert.deepEqual(cases.map((s) => describeSchedule(s, en)), [
    "every 1 minute", "every 5 minutes", "every hour", "every 1 h 30 min", "every 2 hours", "every day", "every 2 days", "cron \"0 9 * * 1-5\" (Europe/Moscow)",
  ]);
});

// Окно агента (лаунчеры) и скрипты установки Windows говорят на языке панели: всё, что
// видит человек, — через Get-PanelText по ключу ps.*. Строки журнала (… | Out-File)
// остаются как есть.
const LAUNCHER_FILES = [
  ...readdirSync(join(root, "agents"), { recursive: true }).map(String).filter((f) => f.endsWith(".ps1")).map((f) => `agents/${f.replaceAll("\\", "/")}`),
  "panel/agent-runtime.ps1",
  ...readdirSync(join(root, "install")).filter((f) => f.endsWith(".ps1")).map((f) => `install/${f}`),
];
const SHOWN = /\b(Write-Host|Stop-WithMessage|Exit-AlreadyRunning|throw|MessageBox)\b/;
const PS_KEY = /^ps\.[a-z0-9_.]+$/;
/** Строковые литералы строки PowerShell: '…' (с '') и "…" (с `-экранированием). */
const psLiterals = (line) => [...line.matchAll(/'((?:[^']|'')*)'|"((?:[^"`]|`.)*)"/g)].map((m) => m[1] ?? m[2]);
/** Литерал — фраза для человека: кириллица или хотя бы два английских слова подряд. */
const isSentence = (s) => !PS_KEY.test(s) && (CYRILLIC.test(s) || /[A-Za-z]{2,}[,.:;!?—-]*\s+[A-Za-z]{2,}/.test(s.replace(/\$\(?[\w.:]+\)?/g, "")));

test("лаунчеры: текст в окне — только ключами Get-PanelText", () => {
  assert.ok(LAUNCHER_FILES.includes("agents/claude/launch.ps1") && LAUNCHER_FILES.includes("agents/codex/launch-telegram-agent.ps1"), "лаунчеры найдены");
  assert.ok(LAUNCHER_FILES.includes("install/start-panel.ps1") && LAUNCHER_FILES.includes("install/migrate-legacy-launchers.ps1"), "скрипты установки найдены");
  const found = [];
  const missing = [];
  for (const rel of LAUNCHER_FILES) {
    read(rel).split(/\r?\n/).forEach((line, i) => {
      const code = line.trim();
      if (code.startsWith("#") || /\bOut-File\b/.test(code)) return;
      for (const s of psLiterals(code)) if (PS_KEY.test(s) && !(s in base)) missing.push(`${rel}:${i + 1} ${s}`);
      if (SHOWN.test(code)) for (const s of psLiterals(code).filter(isSentence)) found.push(`${rel}:${i + 1} ${s}`);
    });
  }
  assert.deepEqual(found, [], "фраза прямо в коде — перенесите в locales/*/panel.json (ps.launcher.*, ps.install.*, ps.migrate.*)");
  assert.deepEqual(missing, [], "ключа нет в словаре");
});

test("проверка лаунчеров ловит фразы на обоих языках и пропускает ключи", () => {
  const flagged = (line) => psLiterals(line).some(isSentence);
  assert.equal(flagged(`Write-Host "Мост остановлен (код $exitCode)." -ForegroundColor Yellow`), true);
  assert.equal(flagged(`Write-Host 'This Codex agent is disabled.'`), true);
  assert.equal(flagged(`throw "Agent config not found: $configFile"`), true);
  assert.equal(flagged(`Stop-WithMessage 'ps.launcher.bad_id' @{ id = $AgentId }`), false);
  assert.equal(flagged(`Write-Host "  $line" -ForegroundColor Yellow`), false);
  assert.equal(flagged(`Stop-WithMessage 'ps.launcher.wrong_engine' @{ expected = 'Claude'; engine = $agent.Engine }`), false);
});

// Панель одна на Windows, macOS и Linux: слово «Windows» — только в настройке
// консолей, которую панель показывает лишь на Windows (terminals.platform === "win32").
test("тексты панели не говорят «Windows» там, где речь о любой системе", async () => {
  const { readFileSync: read } = await import("node:fs");
  const windowsOnly = /^(terminal\.mode_|settings\.consoles\.)/;
  for (const lang of ["ru", "en"]) {
    const web = JSON.parse(read(new URL(`../locales/${lang}/web.json`, import.meta.url), "utf8"));
    const bad = Object.entries(web).filter(([key, text]) => typeof text === "string" && /Windows/.test(text) && !windowsOnly.test(key)).map(([key]) => key);
    assert.deepEqual(bad, [], lang);
  }
});

test("словари: ни один ключ не записан дважды (JSON молча берёт последний)", () => {
  const dir = join(root, "locales");
  const found = [];
  for (const lang of readdirSync(dir)) {
    for (const file of readdirSync(join(dir, lang)).filter((name) => name.endsWith(".json"))) {
      const text = read(`locales/${lang}/${file}`);
      const seen = new Set();
      for (const match of text.matchAll(/^ {2}"([^"]+)":/gm)) {
        if (seen.has(match[1])) found.push(`${lang}/${file}: ${match[1]}`);
        seen.add(match[1]);
      }
    }
  }
  assert.deepEqual(found, [], "ключ повторяется — оставьте одну запись");
});
