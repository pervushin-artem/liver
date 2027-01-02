// Переводы для сервера веб-панели и ядра. Логика подстановок и форм числа — та же
// копия, что исполняет страница (web-panel/public/i18n.js, грузится сюда через vm).
//
// Словари: locales/<язык>/*.json, все файлы языка сливаются в один плоский набор.
// Подписи состояний и действий пульта на русском живут в своих каталогах
// (agent-states.json, panel-actions.json — их читает и консольная панель); здесь
// они становятся ключами state.<code>.label / .hint / .fix и action.<id>.label,
// чтобы перевод был одним механизмом для всего.
//
// Язык панели — один на машину: <AGENT_CONSOLE_HOME>\settings.json, поле language.
// Его нет — панель ещё не настраивали, и страница сначала спрашивает язык.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { readJsonRequired, writeFileAtomic } from "./fsutil.mjs";
import { consoleHome } from "./paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const LOCALES_DIR = join(here, "..", "locales");
const I18N_SOURCE = join(here, "..", "web-panel", "public", "i18n.js");

const sandbox = {};
sandbox.globalThis = sandbox;
sandbox.Intl = Intl;
runInNewContext(readFileSync(I18N_SOURCE, "utf8").replace(/^﻿/, ""), sandbox, { filename: "i18n.js" });
export const { create: createTranslator, placeholders, FALLBACK } = sandbox.I18n;

const LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

/** Языки, для которых есть словарь: [{id, name}] — name на самом этом языке. */
export function availableLanguages(dir = LOCALES_DIR) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && LANG_RE.test(d.name))
    .map((d) => ({ id: d.name, name: String(loadMessages(d.name, dir)["language.self"] ?? d.name) }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Подписи каталогов состояний и действий как ключи словаря (русский — их родной язык). */
function catalogMessages() {
  const states = readJsonRequired(join(here, "agent-states.json")).states;
  const actions = readJsonRequired(join(here, "panel-actions.json")).actions;
  const out = {};
  for (const s of states) {
    out[`state.${s.code}.label`] = s.label;
    out[`state.${s.code}.hint`] = s.hint;
    if (s.fix?.label) out[`state.${s.code}.fix`] = s.fix.label;
  }
  for (const a of actions) out[`action.${a.id}.label`] = a.label;
  return out;
}

const cache = new Map();

/** Все фразы языка одним плоским объектом. Ключ, встреченный в двух файлах, — ошибка. */
export function loadMessages(lang, dir = LOCALES_DIR) {
  const cacheKey = `${dir}|${lang}`;
  if (cache.has(cacheKey)) return cache.get(cacheKey);
  if (!LANG_RE.test(String(lang))) throw new Error(`unknown language ${lang}`);
  const folder = join(dir, lang);
  const messages = lang === "ru" && dir === LOCALES_DIR ? catalogMessages() : {};
  if (existsSync(folder)) {
    for (const file of readdirSync(folder).filter((f) => f.endsWith(".json")).sort()) {
      for (const [key, value] of Object.entries(readJsonRequired(join(folder, file)))) {
        if (key.startsWith("_")) continue;
        if (Object.prototype.hasOwnProperty.call(messages, key)) throw new Error(`${lang}/${file}: key ${key} is defined twice`);
        messages[key] = value;
      }
    }
  }
  cache.set(cacheKey, messages);
  return messages;
}

/** t(key, params) выбранного языка с английским про запас. */
export function translator(lang) {
  const id = availableLanguages().some((l) => l.id === lang) ? lang : FALLBACK;
  return createTranslator(loadMessages(id), id, id === FALLBACK ? {} : loadMessages(FALLBACK));
}

function settingsPath(env = process.env) {
  return join(consoleHome(env), "settings.json");
}

function readSettings(env) {
  const path = settingsPath(env);
  if (!existsSync(path)) return {};
  try { return readJsonRequired(path) ?? {}; } catch { return {}; }
}

/** Язык панели или null, если его ещё не выбирали. */
export function readLanguage(env = process.env) {
  const lang = readSettings(env).language;
  return typeof lang === "string" && availableLanguages().some((l) => l.id === lang) ? lang : null;
}

export function writeLanguage(env, lang) {
  if (!availableLanguages().some((l) => l.id === lang)) throw new Error(`unknown language ${lang}`);
  const settings = { ...readSettings(env), language: lang };
  writeFileAtomic(settingsPath(env), `${JSON.stringify(settings, null, 2)}\n`);
  return lang;
}

// Режим консолей агентов (тот же settings.json): 'liver' — консоли внутри окна Liver
// (Windows: держатель console-host), 'terminal' — прежние вкладки Windows Terminal.
// Читает и супервизор (Get-ConsolesMode в panel/supervisor-launch.ps1).
const CONSOLE_MODES = ["liver", "terminal"];

export function readConsolesMode(env = process.env) {
  return readSettings(env).consoles === "liver" ? "liver" : "terminal";
}

export function writeConsolesMode(env, mode) {
  if (!CONSOLE_MODES.includes(mode)) throw new Error(`unknown consoles mode ${mode}`);
  writeFileAtomic(settingsPath(env), `${JSON.stringify({ ...readSettings(env), consoles: mode }, null, 2)}\n`);
  return mode;
}

// Права администратора для панели на Windows (тот же settings.json, поле runAsAdmin;
// console-core/elevation.mjs). Нет поля — включено: решение владельца, выключает он сам.
export function readRunAsAdmin(env = process.env) {
  return readSettings(env).runAsAdmin !== false;
}

export function writeRunAsAdmin(env, on) {
  writeFileAtomic(settingsPath(env), `${JSON.stringify({ ...readSettings(env), runAsAdmin: on === true }, null, 2)}\n`);
  return on === true;
}

// Каким окном открывать Liver (тот же settings.json, поле newWindow): своей оболочкой (shell/, desktop/handover.mjs),
// пока человек сам не выбрал в «Настройках» прежнее окно — false.
export function readNewWindow(env = process.env) {
  return readSettings(env).newWindow !== false;
}

export function writeNewWindow(env, on) {
  writeFileAtomic(settingsPath(env), `${JSON.stringify({ ...readSettings(env), newWindow: on === true }, null, 2)}\n`);
}

// Сервер без экрана (тот же settings.json, поле headless; ставит install/install-server.mjs): окна Liver и его
// частей нет, панель держит служба systemd (web-panel/serve.mjs), страница — через туннель SSH (docs/СЕРВЕР.md).
export function readHeadless(env = process.env) {
  return readSettings(env).headless === true;
}

export function writeHeadless(env, on) {
  writeFileAtomic(settingsPath(env), `${JSON.stringify({ ...readSettings(env), headless: on === true }, null, 2)}\n`);
}

/** Переводчик языка панели; пока язык не выбран — английский. */
export function panelTranslator(env = process.env) {
  return translator(readLanguage(env) ?? FALLBACK);
}

/**
 * Ошибка ядра с ключом словаря. message — по-русски (консоль, лог, старые тесты), а
 * веб-панель показывает её на языке панели: messageOf(error, t) переводит по key.
 * Так ядру не нужно знать язык, на котором ошибку увидят.
 */
export class TextError extends Error {
  constructor(key, params = {}) {
    super(translator("ru")(key, params));
    this.key = key;
    this.params = params;
  }
}

/** Текст ошибки на языке t: у TextError — по ключу, у прочих — как есть. */
export function messageOf(error, t) {
  if (error && typeof error === "object" && error.key && typeof t === "function" && t.has?.(error.key)) return t(error.key, error.params);
  return String(error?.message ?? error ?? "");
}
