// Уже скачанные модели на этом компьютере: Ollama и LM Studio (docs/ЛОКАЛЬНЫЕ-МОДЕЛИ.md,
// «Уже скачанные модели»). Здесь — только найти и узнать, что это: файлы GGUF с заголовком,
// размер, время, у Ollama — sha256 из имени блоба (Ollama сверяет его при скачивании, поэтому
// он бесплатный). Ничего не копируется, не меняется и не читается целиком: заголовок GGUF —
// первые килобайты файла. Использовать найденное — useExternalModel в model-install.mjs.
//
// Где ищем:
// - Ollama: $OLLAMA_MODELS, иначе ~/.ollama/models (Windows — %USERPROFILE%\.ollama\models), на
//   Linux ещё папка службы /usr/share/ollama/.ollama/models. Манифест
//   manifests/<реестр>/<пространство>/<модель>/<метка> (JSON) → слой
//   application/vnd.ollama.image.model → blobs/sha256-<hex>. Имя — модель:метка.
// - LM Studio: downloadsFolder из ~/.lmstudio/settings.json (если человек сменил папку), иначе
//   ~/.lmstudio/models/<издатель>/<репозиторий>/*.gguf и прежнее ~/.cache/lm-studio/models.
// Пропускаем: не GGUF (нет «GGUF» в начале), проекторы картинок (mmproj, general.type mmproj,
// архитектура clip), адаптеры LoRA (general.type adapter), модели для поиска по смыслу (embedding:
// есть <архитектура>.pooling_type или архитектура bert и её родня — разговаривать они не умеют) и
// модели из нескольких файлов (-00001-of-00003.gguf).
//
// Поиск асинхронный и с пределом обойденных папок (MAX_DIRS), а не только найденных файлов:
// папка моделей, указанная на корень диска, не держит панель.

import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

import { stripBom } from "./fsutil.mjs";

export const SOURCES = Object.freeze(["ollama", "lmstudio"]);
export const SOURCE_NAMES = Object.freeze({ ollama: "Ollama", lmstudio: "LM Studio" });
const OLLAMA_MODEL_LAYER = "application/vnd.ollama.image.model";
const SPLIT_RE = /-\d{5}-of-\d{5}\.gguf$/i;

// --- заголовок GGUF ---------------------------------------------------------------------------
//
// Формат (описание GGUF в репозитории ggml): «GGUF», версия u32 (2 или 3), число тензоров u64, число пар u64,
// затем пары «ключ — тип — значение». Читаем пары до первой tokenizer.* (словарь — мегабайты, он
// не нужен), но не больше maxBytes.

const FIXED = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
const STRING = 8;
const ARRAY = 9;
const MAX_STRING = 1 << 20;

/** Тип квантования general.file_type (llama_ftype) — имя, как у файлов (Q4_K_M). */
export const FILE_TYPES = Object.freeze({
  0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1", 7: "Q8_0", 8: "Q5_0", 9: "Q5_1", 10: "Q2_K", 11: "Q3_K_S", 12: "Q3_K_M", 13: "Q3_K_L",
  14: "Q4_K_S", 15: "Q4_K_M", 16: "Q5_K_S", 17: "Q5_K_M", 18: "Q6_K", 19: "IQ2_XXS", 20: "IQ2_XS", 21: "Q2_K_S", 22: "IQ3_XS", 23: "IQ3_XXS",
  24: "IQ1_S", 25: "IQ4_NL", 26: "IQ3_S", 27: "IQ3_M", 28: "IQ2_S", 29: "IQ2_M", 30: "IQ4_XS", 31: "IQ1_M", 32: "BF16", 36: "TQ1_0", 37: "TQ2_0", 38: "MXFP4",
});

class Cursor {
  constructor(fd, maxBytes) { this.fd = fd; this.max = maxBytes; this.buf = Buffer.alloc(0); this.at = 0; this.filePos = 0; }
  need(n) {
    if (this.buf.length - this.at >= n) return;
    const rest = this.buf.subarray(this.at);
    const want = Math.max(n - rest.length, 64 * 1024);
    if (this.filePos + want > this.max + 64 * 1024) throw new Error("gguf: header too large");
    const chunk = Buffer.alloc(want);
    const got = readSync(this.fd, chunk, 0, want, this.filePos);
    this.filePos += got;
    this.buf = Buffer.concat([rest, chunk.subarray(0, got)]);
    this.at = 0;
    if (this.buf.length < n) throw new Error("gguf: truncated");
  }
  take(n) { this.need(n); const out = this.buf.subarray(this.at, this.at + n); this.at += n; return out; }
  u32() { return this.take(4).readUInt32LE(0); }
  u64() { const v = this.take(8).readBigUInt64LE(0); if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("gguf: number too large"); return Number(v); }
  string() { const n = this.u64(); if (n > MAX_STRING) throw new Error("gguf: string too long"); return this.take(n).toString("utf8"); }
  scalar(type) {
    const b = this.take(FIXED[type]);
    switch (type) {
      case 0: return b.readUInt8(0); case 1: return b.readInt8(0); case 2: return b.readUInt16LE(0); case 3: return b.readInt16LE(0);
      case 4: return b.readUInt32LE(0); case 5: return b.readInt32LE(0); case 6: return b.readFloatLE(0); case 7: return b[0] !== 0;
      case 10: return Number(b.readBigUInt64LE(0)); case 11: return Number(b.readBigInt64LE(0)); case 12: return b.readDoubleLE(0);
      default: throw new Error("gguf: bad type");
    }
  }
  value(type) {
    if (type === STRING) return this.string();
    if (type in FIXED) return this.scalar(type);
    if (type !== ARRAY) throw new Error("gguf: bad type");
    const inner = this.u32();
    const count = this.u64();
    // Короткие числовые массивы (число голов на слой) — нужны; длинные и строки — пропустить.
    if (inner in FIXED && count <= 4096) return Array.from({ length: count }, () => this.scalar(inner));
    if (inner in FIXED) { for (let left = count * FIXED[inner]; left > 0;) { const step = Math.min(left, 1 << 20); this.take(step); left -= step; } return null; }
    if (inner === STRING) { for (let i = 0; i < count; i++) this.string(); return null; }
    throw new Error("gguf: nested array");
  }
}

const num = (v) => (Array.isArray(v) ? v : Number.isFinite(v) ? v : null);

/**
 * Заголовок GGUF или null (не GGUF, битый, не читается). Не бросает.
 * → {version, architecture, type, title, sizeLabel, fileType, quant, contextLength, blockCount,
 *    headCount, headCountKv, embeddingLength, keyLength, valueLength, kvBytesPerToken}
 */
export function readGgufInfo(path, { maxBytes = 32 * 1024 * 1024 } = {}) {
  let fd;
  try { fd = openSync(path, "r"); } catch { return null; }
  try {
    const c = new Cursor(fd, maxBytes);
    if (c.take(4).toString("latin1") !== "GGUF") return null;
    const version = c.u32();
    if (version < 2 || version > 3) return null;
    c.u64(); // тензоров
    const pairs = c.u64();
    const kv = {};
    for (let i = 0; i < pairs; i++) {
      const key = c.string();
      if (key.startsWith("tokenizer.") && kv["general.architecture"]) break;
      kv[key] = c.value(c.u32());
    }
    const arch = typeof kv["general.architecture"] === "string" ? kv["general.architecture"] : null;
    const at = (name) => (arch ? kv[`${arch}.${name}`] : undefined);
    const fileType = Number.isInteger(kv["general.file_type"]) ? kv["general.file_type"] : null;
    const info = {
      version, architecture: arch,
      pooling: arch ? kv[`${arch}.pooling_type`] !== undefined : false,
      type: typeof kv["general.type"] === "string" ? kv["general.type"] : null,
      title: typeof kv["general.name"] === "string" ? kv["general.name"].slice(0, 200) : null,
      sizeLabel: typeof kv["general.size_label"] === "string" ? kv["general.size_label"].slice(0, 40) : null,
      fileType, quant: fileType == null ? null : FILE_TYPES[fileType] ?? null,
      contextLength: num(at("context_length")), blockCount: num(at("block_count")),
      headCount: num(at("attention.head_count")), headCountKv: num(at("attention.head_count_kv")),
      embeddingLength: num(at("embedding_length")), keyLength: num(at("attention.key_length")), valueLength: num(at("attention.value_length")),
    };
    info.kvBytesPerToken = kvBytesPerToken(info);
    return info;
  } catch { return null; } finally { closeSync(fd); }
}

/**
 * Сколько байт кэша (K и V в f16) занимает один токен окна — из заголовка. Число голов KV на слой
 * бывает массивом (у гибридных моделей у части слоёв его нет — 0). Не вычислить — null.
 */
export function kvBytesPerToken(info) {
  const layers = info?.blockCount;
  const heads = info?.headCount;
  const kvHeads = info?.headCountKv ?? heads;
  if (!Number.isInteger(layers) || layers <= 0 || kvHeads == null) return null;
  const firstHeads = Array.isArray(heads) ? heads.find((h) => h > 0) : heads;
  const dimK = info.keyLength ?? (info.embeddingLength && firstHeads ? info.embeddingLength / firstHeads : null);
  const dimV = info.valueLength ?? dimK;
  if (!Number.isFinite(dimK) || !Number.isFinite(dimV) || dimK <= 0) return null;
  const total = Array.isArray(kvHeads) ? kvHeads.reduce((s, h) => s + (Number(h) || 0), 0) : kvHeads * layers;
  if (!Number.isFinite(total) || total <= 0) return null;
  return Math.round(total * (dimK + dimV) * 2);
}

/** Архитектуры моделей для поиска по смыслу (llama.cpp, LLM_ARCH_*): ответов они не пишут. */
export const EMBEDDING_ARCHS = Object.freeze(["bert", "nomic-bert", "nomic-bert-moe", "jina-bert-v2", "jina-bert-v3", "neo-bert", "modern-bert", "eurobert", "t5encoder"]);

/**
 * Не модель для разговора: проектор картинок (mmproj, clip), адаптер LoRA, модель для поиска по
 * смыслу (pooling_type в заголовке или архитектура из EMBEDDING_ARCHS).
 */
export const notChatModel = (name, info) => /mmproj/i.test(name) || ["mmproj", "adapter"].includes(info?.type) || info?.architecture === "clip"
  || info?.pooling === true || EMBEDDING_ARCHS.includes(info?.architecture);

// --- где лежат ------------------------------------------------------------------------------

const userHome = ({ env, platform, home }) => home ?? (platform === "win32" ? env.USERPROFILE : env.HOME) ?? homedir();

function readJson(path, fallback = null) {
  try { return JSON.parse(stripBom(readFileSync(path, "utf8"))); } catch { return fallback; }
}

/** Папки моделей Ollama: OLLAMA_MODELS — только она (так ищет сам Ollama), иначе своя и службы Linux. */
export function ollamaRoots({ env = process.env, platform = process.platform, home = null } = {}) {
  const custom = String(env.OLLAMA_MODELS ?? "").trim();
  if (custom) return [resolve(custom)];
  const roots = [join(userHome({ env, platform, home }), ".ollama", "models")];
  if (platform === "linux") roots.push("/usr/share/ollama/.ollama/models");
  return roots;
}

/** Папки моделей LM Studio: downloadsFolder из его настройки (если задан), потом обычные. */
export function lmStudioRoots({ env = process.env, platform = process.platform, home = null } = {}) {
  const user = userHome({ env, platform, home });
  const roots = [];
  const custom = readJson(join(user, ".lmstudio", "settings.json"), null)?.downloadsFolder;
  if (typeof custom === "string" && isAbsolute(custom)) roots.push(resolve(custom));
  roots.push(join(user, ".lmstudio", "models"), join(user, ".cache", "lm-studio", "models"));
  return [...new Set(roots)];
}

/** Сколько папок обойти за один поиск (все корни вместе) и сколько файлов взять. */
export const MAX_DIRS = 2000;
export const MAX_FILES = 500;

/** Обход без блокировки: глубина, предел папок (общий счётчик budget) и файлов. */
async function walk(root, { depth, budget, limit = MAX_FILES, match }) {
  const found = [];
  const go = async (dir, left) => {
    if (found.length >= limit || budget.dirs <= 0) return;
    budget.dirs--;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (found.length >= limit || budget.dirs <= 0) return;
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (left > 0) await go(p, left - 1); } else if (e.isFile() && match(e.name, p)) found.push(p);
    }
  };
  await go(root, depth);
  return found;
}

/** Короткий id находки для страницы: путь наружу не отдаётся. */
export const externalId = (source, path) => createHash("sha256").update(`${source}\n${resolve(path)}`).digest("hex").slice(0, 16);

/** Файл GGUF: размер, время, заголовок; не GGUF, проектор, не читается — null. */
function describe(source, name, path) {
  let st;
  try { st = statSync(path); } catch { return null; }
  if (!st.isFile() || st.size < 32) return null;
  const info = readGgufInfo(path);
  if (!info || notChatModel(basename(path), info)) return null;
  return {
    id: externalId(source, path), source, name, path: resolve(path), size: st.size, mtimeMs: st.mtimeMs,
    info: { architecture: info.architecture, title: info.title, sizeLabel: info.sizeLabel, quant: info.quant, contextLength: Number.isInteger(info.contextLength) ? info.contextLength : null, kvBytesPerToken: info.kvBytesPerToken },
  };
}

/**
 * Найти модели Ollama и LM Studio (обещание, не бросает). Совпадение с каталогом: у Ollama — по
 * sha256 из имени блоба (verified: true, verifiedBy: "ollama" — сверил Ollama при скачивании), у
 * LM Studio — только кандидат по размеру (catalogId, verified: false): sha считается, когда
 * человек выбрал файл (useExternalModel).
 * → [{id, source, name, path, size, mtimeMs, sha256, catalogId, verified, verifiedBy, info}]
 */
export async function findExternalModels({ env = process.env, platform = process.platform, home = null, catalog = { models: [] }, roots = null, maxDirs = MAX_DIRS } = {}) {
  const budget = { dirs: maxDirs };
  const out = [];
  const seen = new Set();
  const add = (item) => { if (item && !seen.has(item.path)) { seen.add(item.path); out.push(item); } };
  const where = roots ?? { lmstudio: lmStudioRoots({ env, platform, home }), ollama: ollamaRoots({ env, platform, home }) };

  for (const root of where.lmstudio ?? []) {
    const files = await walk(root, { depth: 4, budget, match: (name) => /\.gguf$/i.test(name) && !/mmproj/i.test(name) && !SPLIT_RE.test(name) });
    for (const path of files) {
      const item = describe("lmstudio", relative(root, path).split(sep).join("/"), path);
      if (!item) continue;
      const same = catalog.models.find((m) => m.size === item.size) ?? null;
      add({ ...item, sha256: null, catalogId: same?.id ?? null, verified: false });
    }
  }

  for (const root of where.ollama ?? []) {
    const manifests = join(root, "manifests");
    const named = new Map(); // блоб → имена (несколько меток на один файл)
    for (const file of (await walk(manifests, { depth: 5, budget, match: () => true })).sort()) {
      const layer = readJson(file, null)?.layers?.find?.((l) => l?.mediaType === OLLAMA_MODEL_LAYER);
      const sha = /^sha256:([0-9a-f]{64})$/.exec(String(layer?.digest ?? ""))?.[1];
      if (!sha) continue;
      const parts = relative(manifests, file).split(sep);
      const ns = parts[0] === "registry.ollama.ai" ? parts.slice(1, -1).filter((p, i) => !(i === 0 && p === "library")) : parts.slice(0, -1);
      const name = `${ns.join("/")}:${parts.at(-1)}`;
      if (!named.has(sha)) named.set(sha, []);
      named.get(sha).push(name);
    }
    for (const [sha, names] of named) {
      const item = describe("ollama", names[0], join(root, "blobs", `sha256-${sha}`));
      if (!item) continue;
      const same = catalog.models.find((m) => m.sha256 === sha) ?? null;
      // verified — sha из имени блоба: его сверил Ollama при скачивании, Liver файл не читал
      // (страница так и пишет); подмену потом ловит сверка перед запуском (checkModel).
      add({ ...item, aliases: names.slice(1), sha256: sha, catalogId: same?.id ?? null, verified: Boolean(same), verifiedBy: same ? "ollama" : null });
    }
  }
  return out;
}

/** Имя файла модели для настройки сервера моделей (NAME_RE): лишние знаки — «_». */
export function safeModelFile(path) {
  const name = basename(String(path ?? "")).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[^A-Za-z0-9]+/, "").slice(0, 128).replace(/\.+$/, "");
  return name && !name.includes("..") ? name : "model.gguf";
}

/** id своей модели для агента и шлюза: из имени, только [a-z0-9._:-]. */
export function ownModelId(item) {
  const raw = item?.source === "lmstudio" ? basename(String(item.name ?? "")).replace(/\.gguf$/i, "") : String(item?.name ?? "");
  const id = raw.toLowerCase().replace(/[^a-z0-9._:-]+/g, "-").replace(/^[^a-z0-9]+|[-.]+$/g, "").slice(0, 120);
  return id || "own-model";
}
