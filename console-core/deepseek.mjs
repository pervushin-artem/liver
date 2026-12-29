// DeepSeek — облачная модель по ключу API (движок deepseek таблицы движков). Агент работает тем
// же мостом Codex, что агент на локальной модели, и через тот же сервер моделей: его шлюз для
// DeepSeek переводит Responses ⇄ chat/completions (model-gateway/chat-completions.mjs) и один
// знает ключ. Здесь — то, что нужно всем сторонам без сети: каталог и цены (deepseek.json),
// оценка стоимости, ключ (хранение как у токена бота), настройка и согласие владельца.
// Устройство — docs/АРХИТЕКТУРА.md, «DeepSeek»; что уходит в облако — docs/БЕЗОПАСНОСТЬ.md.
//
// Ключ. Linux и macOS: <каталог консоли>/secrets/deepseek.key, 0600 в каталоге 0700 — каталог
// консоли закрыт агентам на чтение. Windows: <каталог консоли>\secrets\deepseek.dpapi —
// DPAPI учётной записи владельца (как token.dpapi агента Codex). Записывает его панель (поле
// «только для записи»: ключ назад не отдаётся никому), читает — только демон сервера моделей.
// Мосты и агенты ключа не видят: им демон выдаёт свой ключ шлюза на агента.

import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { dpapiProtect, dpapiUnprotect, dpapiUnprotectAsync } from "./codex-token.mjs";
import { readJsonRequired, writeFileAtomic } from "./fsutil.mjs";
import { TextError } from "./i18n.mjs";
import { isValidId } from "./ids.mjs";
import { consoleHome } from "./paths.mjs";
import { securePrivateDir } from "./private-dirs.mjs";
import { MIN_KEY_LENGTH } from "./model-gateway/index.mjs";
import { CONSENT_VERSION, configFile, deepseekConfig, readConfig, readConfigForWrite } from "./model-server/index.mjs";
import { secretsViaDpapi } from "./platform/files.mjs";

export const CATALOG_FILE = join(dirname(fileURLToPath(import.meta.url)), "deepseek.json");
/** Версия текста согласия (живёт в model-server/index.mjs: по ней разбирается настройка). */
export { CONSENT_VERSION };

let cached = null;
/** Каталог моделей и цен DeepSeek (выходит с панелью; дата и ссылки — в самом файле). */
export function readDeepseekCatalog() {
  cached ??= readJsonRequired(CATALOG_FILE);
  return cached;
}

export const deepseekModel = (id, catalog = readDeepseekCatalog()) => catalog.models.find((m) => m.id === id) ?? null;

/** Час пик DeepSeek (цены вдвое выше): будни, часы по UTC из каталога. Праздники КНР не учтены. */
export function isPeak(date = new Date(), catalog = readDeepseekCatalog()) {
  const day = date.getUTCDay();
  const hour = date.getUTCHours() + date.getUTCMinutes() / 60;
  return catalog.peak.days.includes(day) && catalog.peak.hoursUtc.some(([from, to]) => hour >= from && hour < to);
}

/**
 * Оценка стоимости одного ответа в долларах по каталогу: попадание в кэш, промах, вывод.
 * usage — usageOf (model-gateway/chat-completions.mjs). Неизвестная модель — 0 (не придумываем).
 */
export function costOf(usage, modelId, { at = new Date(), catalog = readDeepseekCatalog() } = {}) {
  const model = deepseekModel(modelId, catalog);
  if (!model || !usage) return 0;
  const price = model.pricePer1M[isPeak(at, catalog) ? "peak" : "offPeak"];
  const hit = usage.cache?.hit ?? usage.input_tokens_details?.cached_tokens ?? 0;
  const miss = usage.cache?.miss ?? Math.max(0, (usage.input_tokens ?? 0) - hit);
  return (hit * price.inputCacheHit + miss * price.inputCacheMiss + (usage.output_tokens ?? 0) * price.output) / 1_000_000;
}

// --- ключ -------------------------------------------------------------------------------------

// Одно правило на всех: панель (запись), демон (чтение) и шлюз (ключ поставщика не короче
// MIN_KEY_LENGTH) — иначе панель сохранила бы ключ, которого демон не примет.
const KEY_RE = new RegExp(`^sk-[A-Za-z0-9_-]{${MIN_KEY_LENGTH - 3},200}$`);
/** Похоже ли на ключ API DeepSeek («sk-…», не короче MIN_KEY_LENGTH). Сам ключ проверяет кнопка «Проверить». */
export const isPlausibleDeepseekKey = (value) => KEY_RE.test(String(value ?? "").trim());

export function deepseekKeyPath({ env = process.env, platform = process.platform } = {}) {
  return join(consoleHome(env), "secrets", secretsViaDpapi(platform) ? "deepseek.dpapi" : "deepseek.key");
}

/** Сохранён ли ключ. Значения не читает и не расшифровывает. */
export function hasDeepseekKey({ env = process.env, platform = process.platform } = {}) {
  const path = deepseekKeyPath({ env, platform });
  if (!existsSync(path)) return false;
  if (secretsViaDpapi(platform)) { try { return /^[0-9a-f]{16,}$/i.test(readFileSync(path, "ascii").trim()); } catch { return false; } }
  try { return isPlausibleDeepseekKey(readPosixKey(path)); } catch { return false; }
}

function readPosixKey(path) {
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    if (error.code === "ENOENT") return "";
    if (error.code === "ELOOP") throw new TextError("files.error.not_private", { path });
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (info.uid !== process.getuid()) throw new TextError("files.error.foreign_owner", { path });
    if (!info.isFile() || (info.mode & 0o077) !== 0) throw new TextError("files.error.not_private", { path });
    return readFileSync(fd, "utf8").trim();
  } finally { closeSync(fd); }
}

/** Записать ключ (на Windows — зашифровав DPAPI). Значение отсюда не возвращается и в ошибку не попадает. */
export function writeDeepseekKey(key, { env = process.env, platform = process.platform, powershell } = {}) {
  const value = String(key ?? "").trim();
  if (!isPlausibleDeepseekKey(value)) throw new TextError("deepseek.key.bad_format");
  const path = deepseekKeyPath({ env, platform });
  if (!secretsViaDpapi(platform)) {
    for (const dir of [consoleHome(env), dirname(path)]) securePrivateDir(dir);
    writeFileAtomic(path, `${value}\n`);
    return true;
  }
  const encrypted = dpapiProtect(value, { env, ...(powershell ? { powershell } : {}) });
  if (!encrypted) throw new TextError("deepseek.key.dpapi_failed");
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, `${encrypted}\n`);
  return true;
}

/** Ключ открытым текстом — ТОЛЬКО для демона сервера моделей. Нет или не вышло — "". */
export function openDeepseekKey({ env = process.env, platform = process.platform, powershell } = {}) {
  const path = deepseekKeyPath({ env, platform });
  if (!secretsViaDpapi(platform)) { try { return readPosixKey(path); } catch { return ""; } }
  if (!hasDeepseekKey({ env, platform })) return "";
  const key = dpapiUnprotect(readFileSync(path, "ascii"), { env, ...(powershell ? { powershell } : {}) });
  return isPlausibleDeepseekKey(key) ? key : "";
}

/**
 * То же, что openDeepseekKey, без остановки процесса (DPAPI на Windows — через PowerShell, до
 * минуты): так читает ключ демон, у которого в это время работают шлюзы.
 */
export async function openDeepseekKeyAsync({ env = process.env, platform = process.platform, powershell } = {}) {
  const path = deepseekKeyPath({ env, platform });
  if (!secretsViaDpapi(platform)) { try { return readPosixKey(path); } catch { return ""; } }
  if (!hasDeepseekKey({ env, platform })) return "";
  const key = await dpapiUnprotectAsync(readFileSync(path, "ascii"), { env, ...(powershell ? { powershell } : {}) });
  return isPlausibleDeepseekKey(key) ? key : "";
}

export function removeDeepseekKey({ env = process.env, platform = process.platform } = {}) {
  rmSync(deepseekKeyPath({ env, platform }), { force: true });
}

// --- настройка и согласие ----------------------------------------------------------------------
//
// Раздел "deepseek" файла настройки сервера моделей (model-server/config.json; разбирает его
// readConfig в model-server/index.mjs). Включает его только владелец в панели, отметив согласие
// «данные уходят компании в КНР»; агент на DeepSeek заводится только с отдельной галочкой на
// него (consents) — демон без неё не выдаёт ему ключ шлюза. Запасным движком DeepSeek не
// становится никогда: такого пути в коде нет.

// Раздел пишется поверх всей настройки: читает её readConfigForWrite (испорченная отложена рядом,
// занятая — исключение и записи нет), иначе выбор модели и движка молча стёрлись бы.
function writeSection(env, change) {
  const raw = readConfigForWrite(env) ?? {};
  const current = raw.deepseek && typeof raw.deepseek === "object" && !Array.isArray(raw.deepseek) ? raw.deepseek : {};
  const next = { ...raw, deepseek: change(current) };
  mkdirSync(dirname(configFile(env)), { recursive: true });
  writeFileAtomic(configFile(env), `${JSON.stringify(next, null, 2)}\n`);
  return readConfig(env)?.deepseek;
}

/** Настройка DeepSeek (разобранная) — всегда объект. */
export const deepseekSettings = (env = process.env) => readConfig(env)?.deepseek ?? deepseekConfig(null, env);

/** Включить: только с сохранённым ключом и с согласием (consent === true). */
export function enableDeepseek({ env = process.env, consent = false, model = null, now = new Date(), platform = process.platform, keySaved = null } = {}) {
  if (consent !== true) throw new TextError("deepseek.consent.required");
  if (!(keySaved ?? hasDeepseekKey({ env, platform }))) throw new TextError("deepseek.key.missing");
  if (model !== null && !deepseekModel(model)) throw new TextError("deepseek.model.unknown", { model: String(model) });
  return writeSection(env, (s) => ({ ...s, enabled: true, consentAt: now.toISOString(), consentVersion: CONSENT_VERSION, ...(model ? { model } : {}) }));
}

/** Выключить (ключ остаётся; убрать его — removeDeepseekKey). */
export function disableDeepseek({ env = process.env } = {}) {
  return writeSection(env, (s) => ({ ...s, enabled: false }));
}

/** Предел расходов агента в день, долларов; null — без предела. */
export function setDeepseekCap(cap, { env = process.env } = {}) {
  const value = cap === null || cap === "" || cap === undefined ? null : Number(cap);
  if (value !== null && !(Number.isFinite(value) && value > 0 && value <= 1000)) throw new TextError("deepseek.cap.bad");
  return writeSection(env, (s) => ({ ...s, dailyCapUsd: value }));
}

export function setDeepseekModel(model, { env = process.env } = {}) {
  if (!deepseekModel(model)) throw new TextError("deepseek.model.unknown", { model: String(model) });
  return writeSection(env, (s) => ({ ...s, model }));
}

/**
 * Модель для агента на DeepSeek — только при включённом DeepSeek и с галочкой согласия на этого
 * агента. Ничего не пишет: согласие записывает recordDeepseekConsent, когда агент заведён.
 */
export function deepseekAgentModel(model, { env = process.env, consent = false } = {}) {
  const settings = deepseekSettings(env);
  if (!settings.enabled) throw new TextError("registry.provision.deepseek_disabled");
  if (consent !== true) throw new TextError("deepseek.consent.agent_required");
  const id = String(model ?? "").trim() || settings.model;
  if (!deepseekModel(id)) throw new TextError("deepseek.model.unknown", { model: id });
  return id;
}

/** Согласие владельца на этого агента (по нему демон выдаёт ему ключ шлюза DeepSeek). */
export function recordDeepseekConsent(agentId, { env = process.env, now = new Date() } = {}) {
  if (!isValidId(agentId)) throw new TextError("registry.agent.missing", { id: String(agentId) });
  writeSection(env, (s) => ({ ...s, consents: { ...(s.consents ?? {}), [agentId]: now.toISOString() } }));
}

/** Снять согласие агента (агент ушёл с DeepSeek или удалён): ключ шлюза ему больше не выдаётся. */
export function forgetDeepseekAgent(agentId, { env = process.env } = {}) {
  if (!(agentId in (deepseekSettings(env).consents ?? {}))) return false;
  writeSection(env, (s) => { const consents = { ...(s.consents ?? {}) }; delete consents[agentId]; return { ...s, consents }; });
  return true;
}
