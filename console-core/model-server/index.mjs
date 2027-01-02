// Сервер моделей: один процесс на машину (daemon.mjs) держит llama-server и шлюз моделей
// перед ним. Здесь — то, что нужно всем сторонам без запуска самого демона: где лежат файлы,
// настройка, отметка установленного движка и его проверка, аргументы llama-server, живость
// демона по пульсу и защищённый канал управления. Поднять его и заменить — ensure.mjs.
// Устройство и решения — docs/АРХИТЕКТУРА.md, «Сервер моделей».
//
// Выключено по умолчанию: без файла настройки (<каталог консоли>/model-server/config.json с
// "enabled": true) ensureModelServer (ensure.mjs) ничего не запускает и даже не зовёт node — для всех, кто
// локальными моделями не пользуется, поведение панели не меняется.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ENGINES, ENGINE_TABLE, knownEngine } from "../engines.mjs";
import { withFileLock } from "../file-lock.mjs";
import { readJsonOrDefault, readJsonState, writeFileAtomic } from "../fsutil.mjs";
import { TextError } from "../i18n.mjs";
import { isValidId } from "../ids.mjs";
import { appendLog } from "../log-file.mjs";
import { consoleHome, runtimeDir } from "../paths.mjs";
import { isPaused, readPause } from "../pause-state.mjs";
import { isInside } from "../platform/inside.mjs";
import { cudaNeedsLibraryPath } from "../platform/programs.mjs";
import { beatFresh } from "../timers-base.mjs";
import { pidAlive, processIdentity } from "../platform/processes.mjs";
import { GATEWAY_DEFAULTS } from "../model-gateway/index.mjs";
import { sha256File } from "../download.mjs";
import "../platform/exec-search.mjs"; // не искать программы в текущей папке

export const DAEMON_SCRIPT = fileURLToPath(new URL("./daemon.mjs", import.meta.url));
export const TEMPLATES_DIR = fileURLToPath(new URL("./templates/", import.meta.url));
export const ENGINE_MARKER = "installed.json";
export const BEAT_MS = 5_000;
/** «Поднят на замену демону с этим номером» — в командной строке демона (ensure.mjs → daemon.mjs). */
export const REPLACE_ARG = "--replace";
/**
 * Сколько демон, которого меняют, должен быть без обращений. Не меньше срока, на который устаревает снимок
 * супервизора (STATUS_STALE_MS): по нему видно идущие ходы, а начавшийся после него обратился к шлюзу.
 */
export const REPLACE_QUIET_MS = 45_000;
export const GiB = 1024 ** 3;

// --- где что лежит ------------------------------------------------------------------------
//
// Настройка, состояние и ключ канала управления — в каталоге консоли: он закрыт агентам чужих
// проектов, как ключи таймеров. Движок и веса — в data/runtime (переживают обновление app, не
// в panel: там секреты); агентам закрыты на запись.

export const modelServerDir = (env = process.env) => join(consoleHome(env), "model-server");
export const configFile = (env = process.env) => join(modelServerDir(env), "config.json");
export const stateFile = (env = process.env) => join(modelServerDir(env), "daemon.json");
export const tokenFile = (env = process.env) => join(modelServerDir(env), "control.key");
export const agentsFile = (env = process.env) => join(modelServerDir(env), "agents.json");
export const engineFile = (env = process.env) => join(modelServerDir(env), "engine.json");
export const modelCheckFile = (env = process.env) => join(modelServerDir(env), "model-check.json");
export const logFile = (env = process.env) => join(modelServerDir(env), "daemon.log");
/** Преемник, который ждёт выхода прежнего демона (retireModelServer): { pid, at }. */
const successorFile = (env = process.env) => join(modelServerDir(env), "successor.json");
const lockFile = (env = process.env) => join(modelServerDir(env), "claim.lock");
/** Расход DeepSeek за сутки по агентам (токены, оценка в долларах) — пишет демон. */
export const spendFile = (env = process.env) => join(modelServerDir(env), "spend.json");
// Откат CUDA → Vulkan, переживающий перезапуск демона: {engine, fallbackEngine, kind, at, config} (daemon-cuda.mjs).
export const cudaFallbackFile = (env = process.env) => join(modelServerDir(env), "cuda-fallback.json");
export const enginesRoot = (env = process.env) => runtimeDir("llama", env);
export const modelsRoot = (env = process.env, config = null) => (config?.modelsDir ? resolve(config.modelsDir) : runtimeDir("models", env));

export class ModelServerError extends TextError {
  constructor(kind, params = {}) { super(`models.server.error.${kind}`, params); this.kind = kind; }
}

// --- настройка ----------------------------------------------------------------------------

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DEVICE_RE = /^(none|[A-Za-z]+\d+)$/;
const intIn = (value, min, max, fallback) => (Number.isInteger(value) && value >= min && value <= max ? value : fallback);

/** Версия текста согласия DeepSeek: новый текст — новое согласие (старое не считается). */
export const CONSENT_VERSION = 1;

/**
 * Раздел "deepseek" настройки (облачная модель по ключу, console-core/deepseek.mjs): включён ли
 * (владелец сохранил ключ и дал согласие текущей версии), модель, согласия на агентов, предел
 * расходов в день. baseUrl — только https://api.deepseek.com; http на петле (поддельный сервер
 * проверок) — только при AGENT_CONSOLE_TEST=1. Согласие старой версии текста — DeepSeek
 * выключен (consentOutdated), панель спрашивает согласие снова.
 */
export function deepseekConfig(raw, env = process.env) {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const consents = r.consents && typeof r.consents === "object" && !Array.isArray(r.consents)
    ? Object.fromEntries(Object.entries(r.consents).filter(([id, at]) => isValidId(id) && typeof at === "string")) : {};
  let baseUrl = null;
  if (typeof r.baseUrl === "string") {
    try {
      const url = new URL(r.baseUrl);
      const real = url.protocol === "https:" && url.hostname === "api.deepseek.com" && !url.port && !url.username && !url.password;
      const testLoopback = env?.AGENT_CONSOLE_TEST === "1" && url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);
      if (real || testLoopback) baseUrl = url.href.replace(/\/$/, "");
    } catch { baseUrl = null; }
  }
  const consentVersion = Number.isInteger(r.consentVersion) ? r.consentVersion : null;
  const consented = typeof r.consentAt === "string" && consentVersion === CONSENT_VERSION;
  return {
    enabled: r.enabled === true && consented,
    consentOutdated: r.enabled === true && !consented,
    consentAt: typeof r.consentAt === "string" ? r.consentAt : null,
    consentVersion,
    model: typeof r.model === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(r.model) ? r.model : "deepseek-flash",
    dailyCapUsd: Number.isFinite(r.dailyCapUsd) && r.dailyCapUsd > 0 ? r.dailyCapUsd : null,
    consents,
    baseUrl,
  };
}

/**
 * Настройка сервера моделей или null (файла нет). Что пишет установщик (model-install.mjs) — docs/КОНФИГУРАЦИЯ.md.
 * Битый файл — {enabled:false, error}: лучше не поднять сервер, чем поднять не тот.
 */
export function readConfig(env = process.env) {
  const file = configFile(env);
  if (!existsSync(file)) return null;
  const raw = readJsonOrDefault(file, undefined);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { enabled: false, error: "config", deepseek: deepseekConfig(null, env) };
  const name = (v) => (typeof v === "string" && NAME_RE.test(v) && !v.includes("..") ? v : null);
  const config = {
    enabled: raw.enabled === true,
    engine: name(raw.engine),
    // Ускорение CUDA (model-install-cuda.mjs installAcceleration): engine — сборка CUDA, а это — Vulkan,
    // на который демон откатывается сам, если CUDA не запустилась.
    fallbackEngine: name(raw.fallbackEngine),
    model: name(raw.model),
    modelId: typeof raw.modelId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(raw.modelId) ? raw.modelId : null,
    modelSha256: typeof raw.modelSha256 === "string" && /^[0-9a-f]{64}$/i.test(raw.modelSha256) ? raw.modelSha256.toLowerCase() : null,
    modelsDir: typeof raw.modelsDir === "string" && isAbsolute(raw.modelsDir) ? raw.modelsDir : null,
    // Модель, уже скачанная Ollama или LM Studio (model-install-external.mjs useExternalModel): файл на
    // своём месте, без копии. model — только имя для показа и сверки.
    ...externalFields(raw),
    template: typeof raw.template === "string" && /^[a-z0-9-]{1,64}$/.test(raw.template) ? raw.template : null,
    contextSize: intIn(raw.contextSize, 2048, 262_144, 32_768),
    parallel: intIn(raw.parallel, 1, 4, 1),
    threads: intIn(raw.threads, 1, 512, null),
    device: typeof raw.device === "string" && DEVICE_RE.test(raw.device) ? raw.device : null,
    sleepIdleSeconds: raw.sleepIdleSeconds === -1 ? -1 : intIn(raw.sleepIdleSeconds, 30, 86_400, null),
    cacheRamMiB: intIn(raw.cacheRamMiB, 0, 1_048_576, null),
    deepseek: deepseekConfig(raw.deepseek, env),
  };
  if (config.enabled && (!config.engine || !config.model || !config.template)) return { ...config, enabled: false, error: "config" };
  if (!config.modelId && config.model) config.modelId = config.model.replace(/\.gguf$/i, "").toLowerCase();
  return config;
}

/** Модель движка — в облаке, через шлюз с ключом поставщика и согласием на каждого агента (modelSource таблицы). */
export const cloudEngine = (id) => knownEngine(id)?.modelSource === "api";

/**
 * Включена ли модель агента на его движке — чтобы не запускать молча агента, который ответит
 * «работать не могу» (предупреждение «Запустить» у обеих служб; супервизор Windows спрашивает
 * командой model-on). Модель этой машины — сервер моделей включён; DeepSeek — включён и есть
 * согласие на этого агента. Другие движки — да. Настройки нет или она испорчена — нет. Ключ
 * шлюза и версию текста согласия проверяет сам демон.
 */
export function agentModelOn(engine, agentId, env = process.env) {
  const caps = knownEngine(engine);
  if (caps?.modelServer !== true) return true;
  const raw = readJsonOrDefault(configFile(env), undefined);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  if (cloudEngine(engine)) return raw.deepseek?.enabled === true && Object.hasOwn(raw.deepseek.consents ?? {}, String(agentId));
  return raw.enabled === true;
}

/** Строка журнала демона (daemon.log): время и событие JSON. Сбой записи журнала работе не мешает. */
export function appendDaemonLog(env, event) {
  try { appendLog(logFile(env), `${new Date().toISOString()} ${JSON.stringify(event)}\n`); } catch { /* журнал не важнее работы */ }
}

/**
 * Настройка как есть — для правки и записи поверх (model-install.mjs, deepseek.mjs); null — файла
 * нет. Испорченная откладывается рядом (config.json.corrupt-<время>), об этом строка в журнале
 * демона (daemon.log), и правка начинается с чистого. Не читается (занята дольше короткого
 * повтора) — ModelServerError config_unreadable: записи не будет, файл цел, владелец видит причину.
 */
export function readConfigForWrite(env = process.env) {
  try {
    return readJsonState(configFile(env), {
      onCorrupt: ({ aside, error }) => appendDaemonLog(env, { event: "config_corrupt", aside: basename(aside), error: String(error?.message ?? error) }),
    });
  } catch (error) {
    throw new ModelServerError("config_unreadable", { code: String(error?.code ?? error?.message ?? error) });
  }
}

/** Поля внешней модели (modelPath и что о ней записано при выборе); нет пути — все null. */
export const EXTERNAL_FIELDS = Object.freeze(["modelPath", "modelSource", "modelName", "modelSize", "modelMtimeMs"]);
function externalFields(raw) {
  const path = typeof raw.modelPath === "string" && raw.modelPath.length <= 4096 && isAbsolute(raw.modelPath) && !/[\0\r\n]/.test(raw.modelPath) ? raw.modelPath : null;
  if (!path) return { modelPath: null, modelSource: null, modelName: null, modelSize: null, modelMtimeMs: null };
  return {
    modelPath: path,
    modelSource: ["ollama", "lmstudio"].includes(raw.modelSource) ? raw.modelSource : null,
    modelName: typeof raw.modelName === "string" ? raw.modelName.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 300) || null : null,
    modelSize: Number.isSafeInteger(raw.modelSize) && raw.modelSize > 0 ? raw.modelSize : null,
    modelMtimeMs: Number.isFinite(raw.modelMtimeMs) ? raw.modelMtimeMs : null,
  };
}

/** Нужен ли демон: включены локальные модели или DeepSeek (его шлюз живёт в том же демоне). */
export function modelServerWanted(env = process.env) {
  try { statSync(configFile(env)); } catch { return false; }
  return serverWanted(readConfig(env));
}
/** Настройка включает хоть одно: локальные модели или DeepSeek. */
export const serverWanted = (config) => config?.enabled === true || config?.deepseek?.enabled === true;

// --- движок -------------------------------------------------------------------------------
//
// Отметка установки — <runtime>/llama/<сборка>-<бэкенд>/installed.json; её пишет установщик
// (console-core/model-install.mjs) последним шагом, как у распознавания голоса:
//   { "version": 1, "build": "b13368", "backend": "vulkan|cuda|cpu|metal", "target": "win32-x64",
//     "server": "llama-server.exe", "files": { "<путь внутри папки>": "<sha256>", … } }
// В files — каждая программа и библиотека движка, server — одна из них. Перед КАЖДЫМ запуском
// сверяется каждый файл: подменённую библиотеку движок загрузил бы сам. Полный sha256
// (сборка CUDA — около гигабайта) считается при установке и когда у файла сменились размер или
// время изменения; совпали с записанными в stats отметки — файл тот же, как у модели (checkModel).
//   "stats": { "<путь>": [<размер>, <mtimeMs>], … } — пишет установщик, а сверка дописывает сама.

const BACKENDS = Object.freeze(["vulkan", "cuda", "cpu", "metal"]);

/**
 * Окружение программы движка: на Linux у сборки CUDA библиотеки cudart лежат в её папке —
 * папка программы первой в LD_LIBRARY_PATH (у ubuntu-сборок RPATH $ORIGIN, это — на случай, если
 * библиотека CUDA ищет cudart иначе). Остальным — как есть.
 */
export function engineLibraryEnv(env, { platform = process.platform, backend = null, serverPath = null } = {}) {
  if (!cudaNeedsLibraryPath(platform) || backend !== "cuda" || !serverPath) return env;
  return { ...env, LD_LIBRARY_PATH: [dirname(serverPath), env.LD_LIBRARY_PATH].filter(Boolean).join(":") };
}

export function readEngineMarker(dir) {
  const marker = join(dir, ENGINE_MARKER);
  if (!existsSync(marker)) throw new ModelServerError("engine_missing", { dir });
  const info = readJsonOrDefault(marker, null);
  const files = info?.files && typeof info.files === "object" ? Object.entries(info.files) : [];
  if (!info || typeof info.server !== "string" || !BACKENDS.includes(info.backend) || !files.length
    || !files.some(([name]) => name === info.server)
    || files.some(([name, sha]) => typeof sha !== "string" || !/^[0-9a-f]{64}$/i.test(sha) || !isInside(dir, join(dir, name)))) {
    throw new ModelServerError("engine_marker", { dir });
  }
  return { ...info, dir, serverPath: join(dir, info.server), files: Object.fromEntries(files.map(([n, s]) => [n, s.toLowerCase()])) };
}

/** Отметки файла для сверки без полного sha: [размер, время изменения]. */
export const fileStamp = (path) => { const st = statSync(path); return [st.size, st.mtimeMs]; };
const sameStamp = (a, b) => Array.isArray(a) && Array.isArray(b) && a[0] === b[0] && a[1] === b[1];

/**
 * Проверить движок целиком: отметка, каждый файл на месте и тот же. sha256 файла считается, только
 * если его размер или время изменения не те, что в stats отметки (или их там нет); сошёлся — новые
 * отметки дописываются в installed.json (record), и следующий запуск снова обходится без хеша.
 */
export async function verifyEngine(dir, { hash = sha256File, record = true } = {}) {
  const engine = readEngineMarker(dir);
  const known = engine.stats && typeof engine.stats === "object" && !Array.isArray(engine.stats) ? engine.stats : {};
  const stats = {};
  let hashed = false;
  for (const [name, sha] of Object.entries(engine.files)) {
    const path = join(dir, name);
    if (!existsSync(path)) throw new ModelServerError("engine_file_missing", { file: name });
    const stamp = fileStamp(path);
    if (!sameStamp(known[name], stamp)) {
      if ((await hash(path)) !== sha) throw new ModelServerError("engine_sha_mismatch", { file: name });
      hashed = true;
    }
    stats[name] = stamp;
  }
  if (record && hashed) {
    try {
      const raw = readJsonOrDefault(join(dir, ENGINE_MARKER), null);
      if (raw && typeof raw === "object") writeFileAtomic(join(dir, ENGINE_MARKER), `${JSON.stringify({ ...raw, stats }, null, 2)}\n`);
    } catch { /* не записали — в следующий раз сверим хешем снова */ }
  }
  return { ...engine, stats, hashed };
}

export { sha256File };

/**
 * Файл модели: на месте, внутри папки моделей. С modelSha256 — сверка; полный sha (гигабайты)
 * считается заново, только если сменились размер или время изменения, иначе берётся
 * из прошлой проверки. Без modelSha256 (модель положена вручную) — unverified.
 */
export async function checkModel(config, env = process.env, { hash = sha256File } = {}) {
  if (config.modelPath) return checkExternalModel(config, env, { hash });
  const root = modelsRoot(env, config);
  const path = join(root, config.model);
  if (!isInside(root, path) || !existsSync(path)) throw new ModelServerError("model_missing", { file: config.model });
  const { size, mtimeMs } = statSync(path);
  if (!config.modelSha256) return { path, size, verified: false };
  const cached = readJsonOrDefault(modelCheckFile(env), null);
  let sha = cached?.path === path && cached.size === size && cached.mtimeMs === mtimeMs ? cached.sha256 : null;
  if (!sha) {
    sha = await hash(path);
    writeFileAtomic(modelCheckFile(env), JSON.stringify({ path, size, mtimeMs, sha256: sha }));
  }
  if (sha !== config.modelSha256) throw new ModelServerError("model_sha_mismatch", { file: config.model });
  return { path, size, verified: true };
}

/** Подпись программы, из которой модель (для текстов ошибок). */
const SOURCE_NAMES = { ollama: "Ollama", lmstudio: "LM Studio" };
export const externalLabel = (config) => ({ name: config?.modelName || modelFileName(config?.modelPath), source: SOURCE_NAMES[config?.modelSource] ?? "Ollama / LM Studio" });

/**
 * Что с файлом внешней модели сейчас, без хеша: present — на месте и тот же по записанным размеру
 * (и времени, если sha не знаем), missing — его нет (Ollama или LM Studio удалили или переместили),
 * changed — на его месте другой файл. Не бросает.
 */
export function externalState(config) {
  let st;
  try { st = statSync(resolve(config.modelPath)); } catch { return { state: "missing" }; }
  if (!st.isFile()) return { state: "missing" };
  if (config.modelSize != null && st.size !== config.modelSize) return { state: "changed", size: st.size, mtimeMs: st.mtimeMs };
  if (!config.modelSha256 && config.modelMtimeMs != null && st.mtimeMs !== config.modelMtimeMs) return { state: "changed", size: st.size, mtimeMs: st.mtimeMs };
  return { state: "present", size: st.size, mtimeMs: st.mtimeMs };
}

/**
 * Внешняя модель (Ollama, LM Studio): файл по своему пути, папки моделей панели не касается.
 * Пропал — external_missing, подменён (другой размер; без sha — другое время; sha не сошёлся) —
 * external_changed: обе с подсказкой «выберите снова или скачайте из каталога». Sha известен —
 * сверка как у своей модели (полный подсчёт, только если сменились размер или время).
 */
async function checkExternalModel(config, env, { hash }) {
  const path = resolve(config.modelPath);
  const now = externalState(config);
  if (now.state === "missing") throw new ModelServerError("external_missing", externalLabel(config));
  if (now.state === "changed") throw new ModelServerError("external_changed", externalLabel(config));
  const { size, mtimeMs } = now;
  if (!config.modelSha256) return { path, size, verified: false, external: true };
  const cached = readJsonOrDefault(modelCheckFile(env), null);
  let sha = cached?.path === path && cached.size === size && cached.mtimeMs === mtimeMs ? cached.sha256 : null;
  if (!sha) {
    sha = await hash(path);
    writeFileAtomic(modelCheckFile(env), JSON.stringify({ path, size, mtimeMs, sha256: sha }));
  }
  if (sha !== config.modelSha256) throw new ModelServerError("external_changed", externalLabel(config));
  return { path, size, verified: true, external: true };
}

/** Шаблон разговора «model» — тот, что записан в самом файле GGUF (своя модель): файла шаблона нет. */
export const BUILTIN_TEMPLATE = "model";

export function templatePath(name) {
  if (name === BUILTIN_TEMPLATE) return null;
  const path = join(TEMPLATES_DIR, `${name}.jinja`);
  if (!existsSync(path)) throw new ModelServerError("template_missing", { name });
  return path;
}

// --- аргументы llama-server ---------------------------------------------------------------

/** Потоков: физические ядра − 2, но не меньше одного (машина не должна вставать колом). */
export function threadsFor(hw) {
  const cores = hw?.cpu?.physicalCores ?? hw?.cpu?.logicalCores ?? null;
  return Number.isInteger(cores) && cores > 0 ? Math.max(1, cores - 2) : 2;
}

/** Выгрузка модели после простоя: 5 минут при RAM ≤ 16 ГБ, иначе 15. */
export function sleepSecondsFor(ramBytes) {
  return ramBytes != null && ramBytes <= 16 * GiB ? 300 : 900;
}

/** Кэш префиксов в RAM: у llama-server по умолчанию 8 ГБ — на 16 ГБ машины это много. */
export function cacheRamFor(ramBytes) {
  return ramBytes != null && ramBytes <= 16 * GiB ? 1024 : 4096;
}

/**
 * Командная строка llama-server. Ключа здесь нет и быть не должно: командную строку видят
 * все процессы машины (на Linux и macOS — и чужие пользователи); ключ идёт переменной
 * LLAMA_API_KEY (llama.cpp b13368: `--api-key … (env: LLAMA_API_KEY)`).
 */
export function engineArgs({ modelPath, port, template, contextSize, parallel, threads, device, backend, sleepIdleSeconds, cacheRamMiB }) {
  const args = [
    "-m", modelPath, "--host", "127.0.0.1", "--port", String(port),
    "--no-webui", "--no-slots", "--jinja", ...(template ? ["--chat-template-file", template] : []), "--reasoning", "off",
    "-c", String(contextSize), "-np", String(parallel), "--kv-unified",
    "-t", String(threads), "--sleep-idle-seconds", String(sleepIdleSeconds),
  ];
  if (cacheRamMiB != null) args.push("--cache-ram", String(cacheRamMiB));
  if (backend === "cpu") args.push("-ngl", "0", "--device", "none");
  else {
    args.push("-ngl", "99");
    // Vulkan и CUDA — явное устройство: встроенная видеокарта тоже в списке (Vulkan1 у спайка),
    // и без --device модель разложилась бы и на неё. Metal — одно устройство.
    if (device && backend !== "metal") args.push("--device", device);
  }
  return args;
}

// --- демон: живость и запуск --------------------------------------------------------------

/** Состояние демона из файла; alive — процесс жив и отметился не дольше трёх пульсов назад. */
export function readModelServer(env = process.env) {
  const file = stateFile(env);
  const info = readJsonOrDefault(file, null);
  if (!info) return { alive: false };
  const beatMs = Number(info.beatMs) > 0 ? Number(info.beatMs) : BEAT_MS;
  return { ...info, alive: beatFresh(file, beatMs) && pidAlive(info.pid) };
}

/**
 * Захват места демона под замком (O_EXCL). false — места нет: работает другой, стоит пауза агентов или преемника
 * (successor: он просил прежнего уйти) отменили, пока он ждал. Пауза смотрится здесь, а не только тем, кто поднимал:
 * пока прежний уходил, владелец мог её поставить.
 */
export function claimModelServer(env = process.env, extra = {}, { successor = false } = {}) {
  return withLock(env, () => {
    const current = readModelServer(env);
    if (current.alive && current.pid !== process.pid) return false;
    const cancelled = successor && readJsonOrDefault(successorFile(env), null)?.pid !== process.pid;
    if (cancelled || isPaused(readPause(env))) {
      appendDaemonLog(env, { event: "start_cancelled", reason: cancelled ? "stopped" : "paused" });
      return false;
    }
    rmSync(successorFile(env), { force: true });
    writeFileAtomic(stateFile(env), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), beatMs: BEAT_MS, ...extra }));
    return true;
  });
}

function withLock(env, fn) {
  return withFileLock(lockFile(env), fn, { busy: () => new ModelServerError("busy") });
}

// --- канал управления ---------------------------------------------------------------------
//
// HTTP; запрос браузера (Origin, Referer, Sec-Fetch-*) — отказ, ключ — Bearer из control.key
// в каталоге консоли, новый при каждом старте демона. Команды: status, reload, issue-key,
// revoke-key, stop.
//
// Где слушает. Linux и macOS — TCP 127.0.0.1, Host ровно 127.0.0.1:<порт>: control.key там
// под закрытым корнем (0600) и в запрете чтения профиля Codex, песочнице его не прочесть.
// Windows — именованная труба со случайным именем (controlPipe в daemon.json), Host ровно
// CONTROL_PIPE_HOST. Песочница Codex без elevated (агент на локальной модели) читает всё, что
// читает владелец, control.key тоже: её маркер — ограниченный только на запись (WRITE_RESTRICTED)
// маркер той же учётной записи. Но подключиться к трубе — это открыть её на запись, а запись
// такой маркер проверяет и по своим ограничивающим SID; у трубы, созданной Node с правами по
// умолчанию, их нет — подключение из песочницы получает EPERM (исполнением, Codex 0.179,
// tests/test-local-security.mjs). TCP-порт той же песочнице доступен, поэтому на Windows его нет.

export const CONTROL_COMMANDS = Object.freeze(["status", "reload", "issue-key", "revoke-key", "stop", "deepseek-check", "probe"]);
export const CONTROL_PIPE_HOST = "liver-model-control";
/** Сколько ждать ответа модели на вопрос панели «работает?» (probe): сон модели и ответ. */
export const PROBE_TIMEOUT_MS = 150_000;
const CONTROL_PIPE = /^\\\\\.\\pipe\\liver-model-control-[0-9a-f]{24}$/;
/** Новое имя трубы канала управления (Windows). */
export const newControlPipe = () => `\\\\.\\pipe\\liver-model-control-${randomBytes(12).toString("hex")}`;
/** Канал управления по состоянию демона: { socketPath, host } | { port, host } | null. */
export function controlEndpoint(state) {
  if (typeof state?.controlPipe === "string" && CONTROL_PIPE.test(state.controlPipe)) return { socketPath: state.controlPipe, host: CONTROL_PIPE_HOST };
  if (Number.isInteger(state?.controlPort) && state.controlPort > 0 && state.controlPort < 65_536) return { port: state.controlPort, host: `127.0.0.1:${state.controlPort}` };
  return null;
}

export function controlRequest(env, command, body = {}, { timeoutMs = 15_000 } = {}) {
  if (!CONTROL_COMMANDS.includes(command)) return Promise.reject(new TypeError(`unknown command ${command}`));
  const state = readModelServer(env);
  const endpoint = controlEndpoint(state);
  if (!state.alive || !endpoint) return Promise.reject(new ModelServerError("not_running"));
  let token;
  try { token = readFileSync(tokenFile(env), "utf8").trim(); } catch { return Promise.reject(new ModelServerError("not_running")); }
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  return new Promise((ok, fail) => {
    const req = http.request({
      ...(endpoint.socketPath ? { socketPath: endpoint.socketPath } : { host: "127.0.0.1", port: endpoint.port }),
      path: `/control/${command}`, method: "POST", timeout: timeoutMs,
      headers: { host: endpoint.host, authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": payload.length },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { if (text.length < 1_000_000) text += c; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* ниже */ }
        if (res.statusCode === 200 && json) ok(json);
        else fail(json?.error?.kind ? new ModelServerError(json.error.kind, json.error.params ?? {}) : new ModelServerError("control_failed", { status: res.statusCode }));
      });
    });
    req.on("timeout", () => req.destroy(new ModelServerError("control_failed", { status: "timeout" })));
    req.on("error", fail);
    req.end(payload);
  });
}

/**
 * Ключ агента для шлюза (этап 4: его берёт тот, кто запускает `codex app-server`, и кладёт
 * ТОЛЬКО в окружение app-server как LIVER_LOCAL_KEY). Новый ключ отменяет прежний этого агента.
 * Демон помнит лишь отпечаток (agents.json): перезапуск демона ключи не сбрасывает.
 */
export async function issueAgentKey(agentId, env = process.env, engine = "local") {
  if (!isValidId(agentId)) throw new ModelServerError("bad_agent");
  if (!GATEWAY_ENGINES.includes(engine)) throw new ModelServerError("bad_engine");
  const { key } = await controlRequest(env, "issue-key", { agent: agentId, engine });
  return key;
}

/** Шлюзы демона — по движку агента: у кого в таблице движков `modelServer` (модель этой машины, DeepSeek). */
export const GATEWAY_ENGINES = Object.freeze(ENGINES.filter((id) => ENGINE_TABLE[id].modelServer === true));
/** Чей ключ пускает каждый из двух шлюзов: модель этой машины и облако. */
export const LOCAL_ENGINE = GATEWAY_ENGINES.find((id) => !cloudEngine(id));
export const CLOUD_ENGINE = GATEWAY_ENGINES.find(cloudEngine);

/** Отвечает ли модель сейчас — по пульсу демона (daemon.json, status). */
export const requestsNow = ({ queue, deepseek } = {}) => Boolean(queue?.running || queue?.waiting || deepseek?.running || deepseek?.waiting);

const EXIT_MS = 5_000;
async function exitedIn(pid, ms) {
  for (const deadline = Date.now() + ms; pidAlive(pid);) {
    if (Date.now() >= deadline) return false;
    await new Promise((done) => setTimeout(done, 100));
  }
  return true;
}

/**
 * Демон state уходит: просьбой по каналу; согласился или не ответил, а процесс остался — сигналом, если номер и
 * правда его. quietMs — только незанятого: к модели никто не обращается и не обращался столько времени; не ответил —
 * не трогать. false — отказал. Не вышел и от сигнала или не узнать, он ли это, — исключение not_stopped.
 */
async function leave(env, state, { quietMs = null, timeoutMs = 20_000, kill = (id) => process.kill(id), identify = processIdentity } = {}) {
  // Демон прежней версии условий просьбы не читает: занят ли он — по его пульсу.
  if (quietMs !== null && requestsNow(state.status)) return false;
  try {
    const answer = await controlRequest(env, "stop", { pid: state.pid, ...(quietMs === null ? {} : { quietMs }) }, { timeoutMs: 5_000 });
    if (answer.stopping !== true) return false;
  } catch (error) {
    if (quietMs !== null) { appendDaemonLog(env, { event: "replace_failed", kind: error?.kind ?? error?.code ?? "" }); return false; }
  }
  if (await exitedIn(state.pid, timeoutMs)) return true;
  const identity = identify(state.pid);
  // Номер достался другой программе — демона уже нет.
  if (identity && !/model-server[\\/]daemon\.mjs/.test(identity.commandLine)) return true;
  if (identity) { try { kill(state.pid); } catch { /* уже вышел или не наш — скажет ожидание */ } }
  if (await exitedIn(state.pid, identity ? EXIT_MS : 0)) return true;
  throw new ModelServerError("not_stopped", { pid: state.pid });
}

/**
 * Остановить демона и отменить преемника, который ждёт его выхода: иначе он поднял бы модель сразу после остановки.
 * Отмена и чтение места — под замком захвата: преемник либо ещё увидит отмену, либо уже виден как демон и
 * останавливается следующим кругом. → был ли кто остановлен; не остановился — исключение not_stopped и строка
 * stop_failed в журнале демона: причина там, даже если вызвавшему сказать её некому.
 */
export async function stopModelServer(env = process.env, options = {}) {
  if (!existsSync(modelServerDir(env))) return false;
  let stopped = false;
  for (let last = null; ;) {
    const state = withLock(env, () => { rmSync(successorFile(env), { force: true }); return readModelServer(env); });
    if (!state.alive || state.pid === last) return stopped;
    last = state.pid;
    try { stopped = await leave(env, state, options) || stopped; } catch (error) {
      appendDaemonLog(env, { event: "stop_failed", kind: error.kind ?? error.code ?? error.name, pid: state.pid });
      throw error;
    }
  }
}

/** Преемник ждёт прежнего не дольше: его просьба, срок выхода и сигнал — с запасом. */
const SUCCESSOR_STALE_MS = 120_000;

/**
 * Попросить демона с номером pid уйти, чтобы занять его место (claimModelServer с successor). Просящий сначала
 * объявляет себя: остановка, пришедшая, пока он ждёт, отменит и его. false — не уйдёт: занят, место уже у
 * другого или преемник у него есть.
 */
export async function retireModelServer(env, pid, { quietMs = REPLACE_QUIET_MS, ...options } = {}) {
  const state = withLock(env, () => {
    const current = readModelServer(env);
    const other = readJsonOrDefault(successorFile(env), null);
    const waiting = other && other.pid !== process.pid && Math.abs(Date.now() - other.at) < SUCCESSOR_STALE_MS && pidAlive(other.pid);
    if (!current.alive || current.pid !== pid || waiting) return null;
    writeFileAtomic(successorFile(env), JSON.stringify({ pid: process.pid, at: Date.now() }));
    return current;
  });
  if (!state) return false;
  let gone = false;
  try { gone = await leave(env, state, { quietMs, ...options }); } finally {
    if (!gone) withLock(env, () => { if (readJsonOrDefault(successorFile(env), null)?.pid === process.pid) rmSync(successorFile(env), { force: true }); });
  }
  return gone;
}

/** Здоровье для панели (этап 7): из файла демона, без ключей и текстов. */
export function modelServerStatus(env = process.env) {
  const config = readConfig(env);
  const state = readModelServer(env);
  return {
    enabled: config?.enabled === true,
    configError: config?.error ?? null,
    running: state.alive,
    pid: state.alive ? state.pid : null,
    gatewayPort: state.alive ? state.gatewayPort ?? null : null,
    // Шлюз DeepSeek — свой порт в том же демоне (null — выключен или демона нет).
    deepseek: { enabled: config?.deepseek?.enabled === true, gatewayPort: state.alive && Number.isInteger(state.deepseekPort) ? state.deepseekPort : null },
    ...(state.alive && state.status ? { status: state.status } : {}),
  };
}

// --- ключи провайдера local у Codex ------------------------------------------------------
//
// Повторы делает шлюз (только на прогреве), Codex — никогда: stream_max_retries=0, иначе
// оборванный ход модели пошёл бы вторым запросом с тем же вводом. Срок тишины потока у Codex —
// дольше, чем у шлюза: о зависшей модели первым узнаёт шлюз и отвечает понятной ошибкой.
export const CODEX_PROVIDER_LIMITS = Object.freeze({
  request_max_retries: 0,
  stream_max_retries: 0,
  stream_idle_timeout_ms: GATEWAY_DEFAULTS.idleTimeoutMs + 60_000,
});

const modelFileName = (path) => basename(String(path ?? ""));
