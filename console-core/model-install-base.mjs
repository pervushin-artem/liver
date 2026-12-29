// Основа установки локальной модели (model-install.mjs): каталог local-models.json и ошибки
// установки, подбор модели по железу, что уже стоит, запрет сна на время загрузки, место на
// диске и настройка сервера моделей. Общая для model-install-*.mjs; сама их не зовёт.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, statfsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { readJsonOrDefault, readJsonRequired, writeFileAtomic } from "./fsutil.mjs";
import { cudaVariant, findProgram, GiB, memoryBudget, pickBackend } from "./hardware.mjs";
import { TextError } from "./i18n.mjs";
import {
  configFile, controlRequest, ENGINE_MARKER, enginesRoot, ensureModelServer, EXTERNAL_FIELDS, externalState, modelServerStatus,
  modelsRoot, readConfigForWrite, readEngineMarker, readModelServer, stopModelServer,
} from "./model-server/index.mjs";
import { windowsProgram } from "./platform/exec-search.mjs"; // и не искать программы в текущей папке
import { diskKey } from "./platform/paths.mjs";
import { systemKind } from "./platform/system.mjs";
import { windowsPowerShellEnv } from "./winps.mjs";

export const CATALOG_FILE = join(dirname(fileURLToPath(import.meta.url)), "local-models.json");
export const DISK_RESERVE_BYTES = 10 * GiB; // место = файл + 10 % + 10 ГБ (PLAN 1.4)
export const OVERHEAD_BYTES = 1 * GiB;      // память = файл + KV + 1 ГБ (разведка 01)
export const DOWNLOAD_RETRIES = 8;

export class InstallError extends TextError {
  /** key — свой текст при том же коде (no_acceleration с причиной от железа). */
  constructor(code, params = {}, key = `models.install.error.${code}`) { super(key, params); this.code = code; }
}

/** Почему CUDA не подходит этой машине — причина от hardware.mjs (accelerationReason) словами. */
export const ACCELERATION_REASONS = Object.freeze(["driver_unknown", "driver_too_old", "gpu_too_old", "glibc_too_old"]);
export const noAccelerationError = (reason) => new InstallError("no_acceleration", {},
  ACCELERATION_REASONS.includes(reason) ? `models.install.error.no_acceleration_${reason}` : "models.install.error.no_acceleration");

export function readCatalog(file = CATALOG_FILE) {
  return readJsonRequired(file);
}

export const gb = (bytes) => Math.round((bytes / 1e9) * 10) / 10;

// --- подбор по железу ---------------------------------------------------------------------

/** Цель сборки по найденному железу: настоящая архитектура (Rosetta, x64-Node на ARM). */
export const targetOf = (hw) => `${hw?.platform}-${hw?.cpu?.arch ?? hw?.cpu?.nodeArch}`;

/** Сколько памяти нужно модели: файл + KV на всё окно + 1 ГБ на прочее. */
export function memoryNeed(model) {
  return Number(model.size) + Number(model.kvBytesPerToken ?? 0) * Number(model.contextSize ?? 0) + OVERHEAD_BYTES;
}

/** Сколько места нужно под bytes: сами байты + 10 % + 10 ГБ свободными после. */
export const diskNeed = (bytes) => (bytes > 0 ? Math.ceil(bytes + bytes / 10) + DISK_RESERVE_BYTES : 0);

/**
 * Что советовать этой машине. По умолчанию — модель с role "default" (9B, PLAN 5.9) на
 * бэкенде pickBackend, не влезла в видеопамять — на процессоре, если хватает памяти. Модель с
 * role "use_anyway" (4B: выполнила внедрённую команду в 5 из 5 прогонов спайка) не советуется
 * никогда — только «всё равно маленькую» с предупреждением, и ставится лишь с anyway: true.
 *
 * {available, reason, target, backends, device, recommended: {model, backend} | null,
 *  models: [{id, role, backend, fits, memoryBytes, budgetBytes}], advice,
 *  acceleration: {backend: "cuda", cuda, variant, downloadBytes} | null — сборка CUDA есть в каталоге,
 *  accelerationReason — почему CUDA не подходит видеокарте NVIDIA (pickBackend) или null}
 */
export function recommend(hw, catalog = readCatalog()) {
  const choice = pickBackend(hw);
  const target = targetOf(hw);
  const base = { available: false, reason: null, target, backends: [], device: choice.device ?? null, recommended: null, models: [], advice: choice.advice ?? [], acceleration: null, accelerationReason: choice.accelerationReason ?? null };
  if (!choice.available) return { ...base, reason: choice.reason };
  const builds = catalog.engine?.targets?.[target] ?? {};
  const backends = [...new Set([choice.backend, "cpu"])].filter((b) => builds[b]?.length);
  if (!backends.length) return { ...base, reason: "no_build" };
  const budgets = Object.fromEntries(backends.map((b) => [b, memoryBudget(hw, { ...choice, backend: b }).bytes]));
  const models = catalog.models.map((model) => {
    const need = memoryNeed(model);
    const backend = backends.find((b) => budgets[b] >= need) ?? backends[0];
    return { id: model.id, role: model.role, backend, fits: budgets[backend] >= need, memoryBytes: need, budgetBytes: budgets[backend] };
  });
  const best = models.find((m) => m.role === "default" && m.fits);
  const variant = choice.acceleration ? cudaVariant(choice.acceleration.cuda) : null;
  const acceleration = variant && builds[variant]?.length
    ? { backend: "cuda", cuda: choice.acceleration.cuda, variant, downloadBytes: archiveBytes(builds[variant]) } : null;
  return { ...base, available: true, backends, models, recommended: best ? { model: best.id, backend: best.backend } : null, acceleration };
}

// --- что стоит ----------------------------------------------------------------------------

export const engineDirName = (build, backend) => `${build}-${backend}`;

export function isInside(root, path) {
  const rel = relative(resolve(root), resolve(path));
  return Boolean(rel) && !rel.startsWith("..") && !rel.split(sep).includes("..") && !isAbsolute(rel);
}

/** Установленные движки (папки с целой отметкой) и состояние каждой модели каталога. Не бросает. */
export function localModelsStatus({ env = process.env, catalog = readCatalog() } = {}) {
  const root = enginesRoot(env);
  const engines = [];
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "downloads") continue;
      try {
        const m = readEngineMarker(join(root, entry.name));
        engines.push({ dir: entry.name, build: m.build ?? null, backend: m.backend, target: m.target ?? null, installedAt: m.installedAt ?? null, current: m.build === catalog.engine.build });
      } catch { engines.push({ dir: entry.name, broken: true }); }
    }
  } catch { /* папки ещё нет */ }
  const config = readJsonOrDefault(configFile(env), null);
  const dir = modelsRoot(env, config?.modelsDir && isAbsolute(config.modelsDir) ? config : null);
  const models = catalog.models.map((model) => {
    const path = join(dir, model.file);
    let state = "none";
    let bytes = 0;
    try { bytes = statSync(path).size; state = bytes === model.size ? "installed" : "wrong_size"; } catch {
      try { bytes = statSync(`${path}.part`).size; state = "partial"; } catch { /* нет */ }
    }
    return { id: model.id, file: model.file, state, bytes, size: model.size, active: config?.enabled === true && !config.modelPath && config.model === model.file };
  });
  return {
    engines, models,
    config: config ? { enabled: config.enabled === true, engine: config.engine ?? null, fallbackEngine: config.fallbackEngine ?? null, model: config.model ?? null, external: externalView(config, catalog) } : null,
  };
}

/**
 * Внешняя модель в настройке (Ollama, LM Studio) для страницы — без пути: откуда, имя, размер,
 * модель каталога (по sha) и что с файлом сейчас (present / missing / changed). Нет — null.
 */
function externalView(config, catalog) {
  if (typeof config?.modelPath !== "string" || !isAbsolute(config.modelPath)) return null;
  const same = config.modelSha256 ? catalog.models.find((m) => m.sha256 === config.modelSha256) ?? null : null;
  const now = externalState({ modelPath: config.modelPath, modelSize: config.modelSize ?? null, modelMtimeMs: config.modelMtimeMs ?? null, modelSha256: config.modelSha256 ?? null });
  return {
    source: config.modelSource ?? null, name: config.modelName ?? null, size: Number.isFinite(config.modelSize) ? config.modelSize : null,
    catalogId: same?.id ?? null, state: now.state,
  };
}

/** Стереть папки движков без отметки (обрыв посередине прошлой установки). .part — оставить. */
export function cleanPartialEngines({ env = process.env } = {}) {
  const root = enginesRoot(env);
  const removed = [];
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "downloads") continue;
      const dir = join(root, entry.name);
      if (!existsSync(join(dir, ENGINE_MARKER))) { rmSync(dir, { recursive: true, force: true }); removed.push(dir); }
    }
  } catch { /* папки нет */ }
  return removed;
}

// --- не спать во время загрузки -------------------------------------------------------------
//
// Лучшее, что можно без прав администратора и нативных модулей; не вышло — качаем и так.
// Windows: SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) из скрытого Windows
// PowerShell, который сам выходит, когда пропал процесс панели. macOS: caffeinate -i -w <pid>.
// Linux: systemd-inhibit, если есть, держит tail --pid <pid> (тоже уходит вместе с панелью).

export function keepAwakeCommand({ platform = process.platform, pid = process.pid, env = process.env, find = findProgram } = {}) {
  const kind = systemKind(platform);
  if (kind === "windows") {
    const script = [
      "$k = Add-Type -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);' -Name Awake -Namespace Liver -PassThru",
      "[void]$k::SetThreadExecutionState([uint32]2147483649)",
      `while (Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 15 }`,
    ].join("; ");
    return { file: windowsProgram("powershell.exe", { platform, env }), args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], env: windowsPowerShellEnv(env) };
  }
  if (kind === "macos") return { file: "/usr/bin/caffeinate", args: ["-i", "-w", String(pid)] };
  if (kind) { // третье семейство — Linux
    const inhibit = find("systemd-inhibit", { platform, env, extra: ["/usr/bin", "/bin"] });
    const tail = find("tail", { platform, env, extra: ["/usr/bin", "/bin"] });
    if (!inhibit || !tail) return null;
    return { file: inhibit, args: ["--what=sleep:idle", "--who=Liver", "--why=Downloading a local model", "--mode=block", tail, `--pid=${pid}`, "-f", "/dev/null"] };
  }
  return null;
}

/** Не давать системе спать, пока не позовут stop(). Не бросает. */
export function keepAwake(options = {}) {
  let child = null;
  try {
    const cmd = keepAwakeCommand(options);
    if (cmd && (isAbsolute(cmd.file) ? existsSync(cmd.file) : true)) {
      child = spawn(cmd.file, cmd.args, { stdio: "ignore", windowsHide: true, ...(cmd.env ? { env: cmd.env } : {}) });
      child.on("error", () => {});
      child.unref();
    }
  } catch { child = null; }
  return () => { try { child?.kill(); } catch { /* уже вышел */ } };
}


// --- место на диске -------------------------------------------------------------------------

export function defaultFreeBytes(dir) {
  try { const s = statfsSync(dir); return Number(s.bavail) * Number(s.bsize); } catch { return null; }
}

function nearestExisting(dir) {
  let d = resolve(dir);
  while (!existsSync(d) && dirname(d) !== d) d = dirname(d);
  return d;
}

export const archiveBytes = (archives) => archives.reduce((sum, a) => sum + Number(a[2] ?? 0), 0);

/** Сколько байт модели ещё скачать: 0 — файл целый по размеру, иначе остаток сверх .part. */
export function modelRemaining(path, size) {
  try { if (statSync(path).size === size) return 0; } catch { /* нет файла */ }
  try { return Math.max(0, size - statSync(`${path}.part`).size); } catch { return size; }
}

/**
 * Для страницы: сколько скачать под каждую модель каталога (недостающий движок её бэкенда и
 * остаток модели) и сколько места нужно с запасом (как проверяет установка), и сколько
 * свободно там, куда ляжет модель. rec — ответ recommend() для этой машины.
 */
export function installNeeds({ env = process.env, catalog = readCatalog(), rec = null, freeBytes = defaultFreeBytes } = {}) {
  const root = enginesRoot(env);
  const config = readJsonOrDefault(configFile(env), null);
  const modelsDir = modelsRoot(env, config?.modelsDir && isAbsolute(config.modelsDir) ? config : null);
  let free = null;
  try { free = freeBytes(nearestExisting(modelsDir)); } catch { free = null; }
  const models = catalog.models.map((model) => {
    const offer = rec?.models?.find((m) => m.id === model.id);
    const backend = rec?.recommended?.model === model.id ? rec.recommended.backend : offer?.backend ?? null;
    const archives = backend ? catalog.engine.targets?.[rec.target]?.[backend] ?? [] : [];
    const engineReady = backend ? existsSync(join(root, engineDirName(catalog.engine.build, backend), ENGINE_MARKER)) : false;
    const engineBytes = engineReady ? 0 : archiveBytes(archives);
    const modelBytes = modelRemaining(join(modelsDir, model.file), model.size);
    return { id: model.id, backend, downloadBytes: engineBytes + modelBytes, diskBytes: diskNeed(engineBytes * 2 + modelBytes) };
  });
  return { freeBytes: Number.isFinite(free) ? free : null, models };
}

/**
 * Выключить сервер моделей: настройка — enabled: false (выбор модели остаётся), сам сервер
 * останавливается. Включают его снова установкой с enable: true (файлы уже на месте — ничего
 * не качается). Возвращает true, если настройка была включена.
 */
export async function disableModelServer({ env = process.env, server = defaultServer } = {}) {
  const file = configFile(env);
  const config = readConfigForWrite(env);
  const was = config?.enabled === true;
  if (was) writeFileAtomic(file, `${JSON.stringify({ ...config, enabled: false }, null, 2)}\n`);
  // DeepSeek живёт в том же демоне: при нём демон только выгружает движок (reload), а не уходит.
  if (config?.deepseek?.enabled === true && (server.alive ? server.alive(env) : readModelServer(env).alive)) {
    try { await server.reload(env); } catch { /* ответит при следующей проверке */ }
    return was;
  }
  try { await server.stop(env); } catch { /* не работал */ }
  return was;
}

/** Хватит ли места: по каждому диску — всё, что на него ляжет, + 10 % + 10 ГБ. */
export function checkSpace(needs, freeBytes) {
  const volumes = new Map();
  for (const { dir, bytes } of needs) {
    if (!bytes) continue;
    const at = nearestExisting(dir);
    // Один диск — один счёт: на Windows по букве, иначе по общей родительской папке.
    const key = diskKey(at);
    const prev = volumes.get(key) ?? { at, bytes: 0 };
    volumes.set(key, { at: prev.at, bytes: prev.bytes + bytes });
  }
  for (const { at, bytes } of volumes.values()) {
    const need = diskNeed(bytes);
    const free = freeBytes(at);
    if (free !== null && free < need) throw new InstallError("no_space", { need: gb(need), free: gb(free) });
  }
}

// --- настройка сервера моделей --------------------------------------------------------------

/**
 * Записать выбор в model-server/config.json. enable: true — включить (и потом reload/ensure);
 * без него включённую настройку не трогаем (возвращает false), выключенную — обновляем.
 * Свои поля владельца (modelsDir, threads, parallel…) сохраняются; device — только у того же движка.
 */
export function writeServerConfig(env, { engine, model, enable, acceleration = null }) {
  const file = configFile(env);
  const current = readConfigForWrite(env) ?? {};
  if (!enable && current.enabled === true) return false;
  const next = {
    ...current, enabled: enable === true, engine, model: model.file, modelId: model.id, modelSha256: model.sha256, template: model.template,
    contextSize: Number.isInteger(current.contextSize) && !current.modelPath ? current.contextSize : model.contextSize,
  };
  // Модель каталога в своей папке — внешняя (Ollama, LM Studio) забывается: окно — снова каталога.
  for (const field of EXTERNAL_FIELDS) delete next[field];
  // Ускорение CUDA (папка сборки CUDA) поверх этого движка: повторная установка и «Включить» его не снимают.
  if (typeof acceleration === "string" && acceleration) { next.engine = acceleration; next.fallbackEngine = engine; }
  else delete next.fallbackEngine;
  if (current.engine !== next.engine) delete next.device;
  mkdirSync(dirname(file), { recursive: true });
  writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  return true;
}

export const defaultServer = {
  status: modelServerStatus,
  alive: (env) => readModelServer(env).alive,
  reload: (env) => controlRequest(env, "reload"),
  ensure: (env) => ensureModelServer(env),
  stop: (env) => stopModelServer(env),
};

