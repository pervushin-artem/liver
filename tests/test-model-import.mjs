// Уже скачанные модели Ollama и LM Studio (console-core/model-import.mjs, useExternalModel в
// console-core/model-install.mjs, docs/ЛОКАЛЬНЫЕ-МОДЕЛИ.md, «Уже скачанные модели»): поиск по
// поддельным папкам Ollama и LM Studio во временной папке (манифесты, блобы, заголовки GGUF,
// проекторы и не-GGUF пропускаются, OLLAMA_MODELS и downloadsFolder LM Studio), совпадение с
// каталогом по sha, запись в настройку без копии, сервер моделей запускает файл по его пути
// (поддельный llama-server — tests/fixtures/fake-llama.mjs), пропавший и подменённый файл —
// понятная ошибка, «Забыть» файл не трогает, API веб-панели без путей. Настоящие папки Ollama и
// LM Studio этого компьютера тест не читает: дом — временная папка.
import "./fixtures/clean-agent-env.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  externalId, findExternalModels, kvBytesPerToken, lmStudioRoots, ollamaRoots, ownModelId, readGgufInfo, safeModelFile,
} from "../console-core/model-import.mjs";
import { hashWithProgress, MIN_AGENT_CONTEXT, ownModelPlan } from "../console-core/model-install-external.mjs";
import { localModelsStatus, recommend, removeLocalModel, useExternalModel } from "../console-core/model-install.mjs";
import { checkModel, configFile, engineArgs, enginesRoot, modelCheckFile, modelsRoot, readConfig, stopModelServer } from "../console-core/model-server/index.mjs";
import { engineConfigKey } from "../console-core/model-server/daemon-settings.mjs";
import { runDaemon } from "../console-core/model-server/daemon.mjs";
import { messageOf, translator } from "../console-core/i18n.mjs";
import { cleanEnv, cleanPanelOptions } from "./helpers/clean-machine.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const FAKE = join(ROOT, "tests", "fixtures", "fake-llama.mjs");
const GiB = 1024 ** 3;
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(`не дождались: ${what}`);
    await sleep(50);
  }
}

// --- файл GGUF ------------------------------------------------------------------------------

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = (s) => { const b = Buffer.from(s, "utf8"); return Buffer.concat([u64(b.length), b]); };
function val(type, v) {
  if (type === 4) return u32(v);
  if (type === 8) return str(v);
  if (type === 9) return Buffer.concat([u32(v.type), u64(v.items.length), ...v.items.map((x) => val(v.type, x))]);
  throw new Error(`тип ${type}`);
}
/** Файл GGUF v3: пары [ключ, тип, значение] и хвост «весов» (уникальный — свой sha). */
function gguf(pairs, tail = "weights") {
  return Buffer.concat([Buffer.from("GGUF"), u32(3), u64(0), u64(pairs.length), ...pairs.map(([k, t, v]) => Buffer.concat([str(k), u32(t), val(t, v)])), Buffer.from(tail)]);
}
/** Модель для разговора: llama, 32 слоя, 8 голов KV по 128 — 131 072 байт кэша на токен. */
const chat = (name, { ctx = 40_960, tail = name, fileType = 15 } = {}) => gguf([
  ["general.architecture", 8, "llama"], ["general.name", 8, name], ["general.size_label", 8, "8B"], ["general.file_type", 4, fileType],
  ["llama.context_length", 4, ctx], ["llama.block_count", 4, 32], ["llama.embedding_length", 4, 4096],
  ["llama.attention.head_count", 4, 32], ["llama.attention.head_count_kv", 4, 8],
  ["tokenizer.ggml.tokens", 9, { type: 8, items: Array.from({ length: 2000 }, (_, i) => `tok${i}`) }],
], tail);
const projector = (tail) => gguf([["general.architecture", 8, "clip"], ["general.type", 8, "mmproj"]], tail);

// --- железо и мир ---------------------------------------------------------------------------

const HW = {
  platform: "linux", cpu: { arch: "x64", nodeArch: "x64", physicalCores: 8, logicalCores: 16 },
  memory: { totalBytes: 32 * GiB, availableBytes: 20 * GiB, limitBytes: null },
  gpus: [{ vendor: "amd", name: "AMD Radeon RX 7800 XT", vramBytes: 16 * GiB, integrated: false, unifiedMemory: false }], libc: { family: "glibc", version: "2.39" },
};

/** Временный дом с поддельными Ollama и LM Studio, каталог из одной модели, установленный поддельный движок. */
function world() {
  const root = mkdtempSync(join(tmpdir(), "ac-model-import-"));
  // Чистая машина: профиль — root (Ollama и LM Studio — только поддельные внутри него), OLLAMA_MODELS снят.
  const env = { ...cleanEnv(root), AGENT_CONSOLE_HOME: join(root, "data", "panel"), AGENT_CONSOLE_MODEL_ENGINE_RUNNER: "node", FAKE_LLAMA_RECORD: join(root, "record.jsonl") };
  for (const name of Object.keys(env)) if (/^FAKE_LLAMA_/.test(name) && name !== "FAKE_LLAMA_RECORD") delete env[name];
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });

  const catalogFile = chat("Catalog Model", { tail: "catalog weights" });
  const ollama = join(root, ".ollama", "models");
  const blob = (buf) => { mkdirSync(join(ollama, "blobs"), { recursive: true }); writeFileSync(join(ollama, "blobs", `sha256-${sha(buf)}`), buf); return sha(buf); };
  const manifest = (parts, layers) => {
    const file = join(ollama, "manifests", ...parts);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify({ schemaVersion: 2, layers }));
  };
  const own = chat("Qwen3 8B", { tail: "ollama own" });
  const ownSha = blob(own);
  const catSha = blob(catalogFile);
  const visionSha = blob(chat("Gemma Vision", { tail: "vision model" }));
  const projSha = blob(projector("vision projector"));
  const junkSha = blob(Buffer.from("not a model at all, just bytes"));
  const layer = (digest, mediaType = "application/vnd.ollama.image.model") => ({ mediaType, digest: `sha256:${digest}`, size: 1 });
  manifest(["registry.ollama.ai", "library", "qwen3", "8b"], [layer(ownSha), { mediaType: "application/vnd.ollama.image.template", digest: `sha256:${"a".repeat(64)}` }]);
  manifest(["registry.ollama.ai", "library", "qwen3", "latest"], [layer(ownSha)]);
  manifest(["hf.co", "unsloth", "Catalog-GGUF", "Q4_K_M"], [layer(catSha)]);
  manifest(["registry.ollama.ai", "library", "gemma3", "4b"], [layer(visionSha), layer(projSha, "application/vnd.ollama.image.projector")]);
  manifest(["registry.ollama.ai", "library", "broken", "1b"], [layer(junkSha)]);
  manifest(["registry.ollama.ai", "library", "gone", "1b"], [layer("b".repeat(64))]);

  const lm = join(root, ".lmstudio", "models", "lmstudio-community", "Mistral-7B-GGUF");
  mkdirSync(lm, { recursive: true });
  const mistral = chat("Mistral 7B", { tail: "mistral weights" });
  writeFileSync(join(lm, "Mistral 7B (Q4_K_M).gguf"), mistral);
  writeFileSync(join(lm, "mmproj-model-f16.gguf"), projector("lm projector"));
  writeFileSync(join(lm, "vision-adapter.gguf"), projector("renamed projector"));
  writeFileSync(join(lm, "fake.gguf"), "this is not gguf");
  writeFileSync(join(lm, "Big-00001-of-00002.gguf"), chat("Split", { tail: "split" }));
  // Не для разговора: модели для поиска по смыслу (bert, nomic-bert, llama с pooling_type) и адаптер LoRA.
  writeFileSync(join(lm, "bge-small.gguf"), gguf([["general.architecture", 8, "bert"], ["bert.block_count", 4, 12]], "bert"));
  writeFileSync(join(lm, "nomic-embed.gguf"), gguf([["general.architecture", 8, "nomic-bert"]], "nomic"));
  writeFileSync(join(lm, "embed-llama.gguf"), gguf([["general.architecture", 8, "llama"], ["llama.pooling_type", 4, 1], ["llama.block_count", 4, 2]], "embed llama"));
  writeFileSync(join(lm, "lora.gguf"), gguf([["general.architecture", 8, "llama"], ["general.type", 8, "adapter"]], "lora"));
  const lmCatalog = join(root, ".lmstudio", "models", "unsloth", "Catalog-GGUF");
  mkdirSync(lmCatalog, { recursive: true });
  writeFileSync(join(lmCatalog, "Catalog-Q4_K_M.gguf"), catalogFile);

  // Каталог: модель Catalog и ещё одна того же размера, что Mistral (кандидат по размеру, sha другой).
  const catalog = {
    version: 1,
    engine: { name: "llama.cpp", build: "b1", license: "MIT", base: ["http://127.0.0.1:9/"], targets: { "linux-x64": { vulkan: [["v.tar.gz", "0".repeat(64), 1]], cpu: [["c.tar.gz", "0".repeat(64), 1]] } } },
    models: [
      { id: "cat", name: "Catalog Model", role: "default", file: "cat.gguf", size: catalogFile.length, sha256: sha(catalogFile), template: "qwen35-panel", contextSize: 32768, kvBytesPerToken: 0, license: "MIT", urls: [] },
      { id: "same-size", name: "Same Size", role: "use_anyway", file: "same.gguf", size: mistral.length, sha256: "c".repeat(64), template: "qwen35-panel", contextSize: 32768, kvBytesPerToken: 0, license: "MIT", urls: [] },
    ],
  };

  // Движок уже стоит (поддельный llama-server): установка его не качает.
  const engineDir = join(enginesRoot(env), "b1-vulkan");
  mkdirSync(engineDir, { recursive: true });
  copyFileSync(FAKE, join(engineDir, "llama-server.mjs"));
  writeFileSync(join(engineDir, "installed.json"), JSON.stringify({ version: 1, build: "b1", backend: "vulkan", target: "linux-x64", server: "llama-server.mjs", files: { "llama-server.mjs": sha(readFileSync(FAKE)) } }));

  const serverCalls = [];
  const server = { alive: () => false, ensure: () => { serverCalls.push("ensure"); return "started"; }, reload: async () => { serverCalls.push("reload"); }, stop: async () => { serverCalls.push("stop"); return true; }, status: () => ({}) };
  const hashed = [];
  const hash = async (path, o) => { hashed.push(path); const body = readFileSync(path); o?.onProgress?.(body.length, body.length); return sha(body); };
  const opts = (extra = {}) => ({ env, catalog, hardware: HW, server, hash, awake: () => () => {}, freeBytes: () => 1e15, probe: async () => { throw new Error("движок не ставится"); }, ...extra });
  const find = () => findExternalModels({ env, catalog, home: root, platform: "linux", roots: { ollama: [ollama], lmstudio: lmStudioRoots({ env, platform: "linux", home: root }) } });
  return { root, env, catalog, ollama, lm, lmCatalog, catalogFile, mistral, own, ownSha, catSha, server, serverCalls, hashed, opts, find, cleanup: () => removeTestDir(root) };
}

// --- заголовок GGUF -------------------------------------------------------------------------

test("заголовок GGUF: архитектура, имя, размер, квантование, окно и кэш на токен; не GGUF и обрывок — null", () => {
  const root = mkdtempSync(join(tmpdir(), "ac-gguf-"));
  try {
    const file = join(root, "m.gguf");
    writeFileSync(file, chat("Llama 3.1 8B Instruct"));
    const info = readGgufInfo(file);
    assert.deepEqual([info.version, info.architecture, info.title, info.sizeLabel, info.quant, info.contextLength], [3, "llama", "Llama 3.1 8B Instruct", "8B", "Q4_K_M", 40_960]);
    assert.equal(info.kvBytesPerToken, 32 * 8 * (128 + 128) * 2, "32 слоя × 8 голов × (K 128 + V 128) × f16");
    // Число голов KV на слой массивом (гибридная модель: у части слоёв кэша нет).
    assert.equal(kvBytesPerToken({ blockCount: 4, headCount: 16, headCountKv: [4, 0, 4, 0], embeddingLength: 2048 }), (4 + 4) * (128 + 128) * 2);
    assert.equal(kvBytesPerToken({ blockCount: 4 }), null, "голов не знаем — не выдумываем");
    writeFileSync(file, "GGML not a gguf file at all");
    assert.equal(readGgufInfo(file), null);
    writeFileSync(file, chat("x").subarray(0, 40));
    assert.equal(readGgufInfo(file), null, "обрезанный заголовок");
    assert.equal(readGgufInfo(join(root, "нет.gguf")), null);
  } finally { removeTestDir(root); }
});

// --- поиск ------------------------------------------------------------------------------------

test("поиск: Ollama (манифест → блоб, имя модель:метка, метки одного файла — одна запись) и LM Studio; проекторы, адаптеры, модели для поиска по смыслу, не-GGUF, пропавшие и составные — мимо", async () => {
  const w = world();
  try {
    const found = await w.find();
    const rows = found.map((f) => [f.source, f.name, f.catalogId, f.verified]).sort();
    assert.deepEqual(rows, [
      ["lmstudio", "lmstudio-community/Mistral-7B-GGUF/Mistral 7B (Q4_K_M).gguf", "same-size", false],
      ["lmstudio", "unsloth/Catalog-GGUF/Catalog-Q4_K_M.gguf", "cat", false],
      ["ollama", "gemma3:4b", null, false],
      ["ollama", "hf.co/unsloth/Catalog-GGUF:Q4_K_M", "cat", true],
      ["ollama", "qwen3:8b", null, false],
    ].sort());
    const qwen = found.find((f) => f.name === "qwen3:8b");
    assert.deepEqual(qwen.aliases, ["qwen3:latest"], "вторая метка того же файла");
    assert.equal(qwen.sha256, w.ownSha, "sha Ollama — из имени блоба, без подсчёта");
    assert.deepEqual([qwen.info.architecture, qwen.info.title, qwen.info.sizeLabel, qwen.info.quant], ["llama", "Qwen3 8B", "8B", "Q4_K_M"]);
    assert.equal(qwen.size, w.own.length);
    assert.equal(qwen.id, externalId("ollama", qwen.path));
    assert.match(qwen.id, /^[0-9a-f]{16}$/);
    const lmItem = found.find((f) => f.source === "lmstudio" && f.catalogId === "cat");
    assert.equal(lmItem.sha256, null, "LM Studio — sha не считается при поиске");
    assert.equal(found.find((f) => f.name === "hf.co/unsloth/Catalog-GGUF:Q4_K_M").verifiedBy, "ollama", "сверил Ollama, а не панель");
  } finally { w.cleanup(); }
});

test("поиск не держит панель: обход асинхронный, предел папок (а не только файлов) — корень диска не обходится целиком", async () => {
  const w = world();
  try {
    // Сотня пустых папок перед моделью: с пределом в 20 папок до неё не дойти, по умолчанию — дойти.
    const wide = join(w.root, "wide");
    for (let i = 0; i < 100; i++) mkdirSync(join(wide, `a${String(i).padStart(3, "0")}`, "x"), { recursive: true });
    mkdirSync(join(wide, "zzz", "repo"), { recursive: true });
    writeFileSync(join(wide, "zzz", "repo", "late.gguf"), chat("Late", { tail: "late" }));
    const run = (maxDirs) => findExternalModels({ env: w.env, catalog: w.catalog, roots: { lmstudio: [wide], ollama: [] }, ...(maxDirs ? { maxDirs } : {}) });
    const pending = run();
    assert.ok(pending instanceof Promise, "поиск — обещание");
    assert.deepEqual((await pending).map((f) => f.name), ["zzz/repo/late.gguf"]);
    assert.deepEqual(await run(20), [], "предел папок остановил обход");
  } finally { w.cleanup(); }
});

test("где искать: OLLAMA_MODELS — только она; Linux — ещё папка службы; downloadsFolder LM Studio — первой", async () => {
  const w = world();
  try {
    assert.deepEqual(ollamaRoots({ env: { OLLAMA_MODELS: join(w.root, "elsewhere") }, platform: "linux", home: w.root }), [join(w.root, "elsewhere")]);
    assert.deepEqual(ollamaRoots({ env: {}, platform: "linux", home: "/home/user" }), [join("/home/user", ".ollama", "models"), "/usr/share/ollama/.ollama/models"]);
    assert.deepEqual(ollamaRoots({ env: { USERPROFILE: "C:\\Users\\user" }, platform: "win32" }), [join("C:\\Users\\user", ".ollama", "models")]);
    assert.deepEqual(ollamaRoots({ env: { HOME: "/Users/user" }, platform: "darwin" }), [join("/Users/user", ".ollama", "models")]);
    // OLLAMA_MODELS — модели оттуда, обычная папка не смотрится.
    const moved = join(w.root, "disk-d", "ollama");
    mkdirSync(join(moved, "blobs"), { recursive: true });
    const m = chat("Moved", { tail: "moved" });
    writeFileSync(join(moved, "blobs", `sha256-${sha(m)}`), m);
    mkdirSync(join(moved, "manifests", "registry.ollama.ai", "library", "moved"), { recursive: true });
    writeFileSync(join(moved, "manifests", "registry.ollama.ai", "library", "moved", "1b"), JSON.stringify({ layers: [{ mediaType: "application/vnd.ollama.image.model", digest: `sha256:${sha(m)}` }] }));
    const env = { ...w.env, OLLAMA_MODELS: moved };
    const names = (await findExternalModels({ env, catalog: w.catalog, platform: "darwin", home: w.root })).filter((f) => f.source === "ollama").map((f) => f.name);
    assert.deepEqual(names, ["moved:1b"]);
    // LM Studio с папкой моделей на другом диске.
    const custom = join(w.root, "disk-e", "lm");
    mkdirSync(join(custom, "pub", "repo"), { recursive: true });
    writeFileSync(join(custom, "pub", "repo", "phi.gguf"), chat("Phi", { tail: "phi" }));
    writeFileSync(join(w.root, ".lmstudio", "settings.json"), JSON.stringify({ downloadsFolder: custom }));
    const lmNames = (await findExternalModels({ env, catalog: w.catalog, platform: "darwin", home: w.root })).filter((f) => f.source === "lmstudio").map((f) => f.name);
    assert.ok(lmNames.includes("pub/repo/phi.gguf") && lmNames.includes("unsloth/Catalog-GGUF/Catalog-Q4_K_M.gguf"), lmNames.join(", "));
  } finally { w.cleanup(); }
});

test("имена для настройки: файл — только [A-Za-z0-9._-], id своей модели — из имени", () => {
  assert.equal(safeModelFile("/x/Mistral 7B (Q4_K_M).gguf"), "Mistral_7B__Q4_K_M_.gguf");
  assert.equal(safeModelFile(`/x/sha256-${"a".repeat(64)}`), `sha256-${"a".repeat(64)}`);
  assert.equal(safeModelFile("/x/..."), "model.gguf");
  assert.equal(ownModelId({ source: "ollama", name: "hf.co/unsloth/Qwen3-8B-GGUF:Q4_K_M" }), "hf.co-unsloth-qwen3-8b-gguf:q4_k_m");
  assert.equal(ownModelId({ source: "lmstudio", name: "pub/repo/Mistral 7B (Q4).gguf" }), "mistral-7b-q4");
});

test("подсчёт sha: ход в байтах и отмена сразу, а не после конца файла", async () => {
  const root = mkdtempSync(join(tmpdir(), "ac-hash-"));
  try {
    const file = join(root, "m.gguf");
    const body = Buffer.alloc(3 * 1024 * 1024, 7);
    writeFileSync(file, body);
    const seen = [];
    assert.equal(await hashWithProgress(file, { onProgress: (done, total) => seen.push([done, total]) }), sha(body));
    assert.deepEqual(seen.at(-1), [body.length, body.length]);
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(hashWithProgress(file, { signal: abort.signal }), (e) => e.code === "ABORTED");
    // Отмена посреди: поток останавливается.
    const mid = new AbortController();
    const running = hashWithProgress(file, { signal: mid.signal });
    mid.abort();
    await assert.rejects(running, (e) => e.code === "ABORTED");
  } finally { removeTestDir(root); }
});

// --- окно и память своей модели ------------------------------------------------------------------

test("своя модель: окно из заголовка, уменьшается до 16 384 по памяти; не помещается — fits: false; короткое окно — tooSmall", () => {
  const catalog = { engine: { targets: { "linux-x64": { vulkan: [["v", "0", 1]], cpu: [["c", "0", 1]] } } }, models: [] };
  const rec = recommend(HW, catalog);
  const info = { contextLength: 131_072, kvBytesPerToken: 131_072 };
  const small = ownModelPlan(HW, rec, { size: 5 * GiB, info });
  assert.deepEqual([small.backend, small.contextSize, small.fits], ["vulkan", 32_768, true], "окно не больше 32 768");
  const tight = ownModelPlan(HW, rec, { size: 8 * GiB, info });
  assert.deepEqual([tight.backend, tight.contextSize], ["vulkan", MIN_AGENT_CONTEXT], "32 768 не влезает в видеопамять — окно вдвое меньше");
  const cpu = ownModelPlan(HW, rec, { size: 10 * GiB, info });
  assert.deepEqual([cpu.backend, cpu.contextSize], ["cpu", 32_768], "в видеопамять не влезла — на процессоре");
  const huge = ownModelPlan(HW, rec, { size: 60 * GiB, info });
  assert.equal(huge.fits, false);
  assert.ok(huge.memoryBytes > huge.budgetBytes);
  assert.equal(ownModelPlan(HW, rec, { size: GiB, info: { contextLength: 8192, kvBytesPerToken: 1000 } }).tooSmall, true);
  const unknown = ownModelPlan(HW, rec, { size: GiB, info: { contextLength: null, kvBytesPerToken: null } });
  assert.deepEqual([unknown.kvEstimated, unknown.contextSize], [true, 32_768], "заголовок не назвал кэш — оценка как у 8B");
});

// --- использовать ----------------------------------------------------------------------------

test("Ollama, совпало с каталогом по sha: настройки каталога, файл на месте, sha не пересчитывается; движок не качается", async () => {
  const w = world();
  try {
    const found = (await w.find()).find((f) => f.source === "ollama" && f.catalogId === "cat");
    const result = await useExternalModel(w.opts({ found, enable: true }));
    assert.deepEqual([result.catalogId, result.verified, result.backend, result.engine], ["cat", true, "vulkan", "b1-vulkan"]);
    const config = JSON.parse(readFileSync(configFile(w.env), "utf8"));
    assert.equal(config.modelPath, found.path);
    assert.deepEqual([config.enabled, config.modelSource, config.modelName, config.modelId, config.template, config.contextSize, config.modelSha256],
      [true, "ollama", "hf.co/unsloth/Catalog-GGUF:Q4_K_M", "cat", "qwen35-panel", 32768, w.catSha]);
    assert.deepEqual([config.modelSize, config.modelMtimeMs], [statSync(found.path).size, statSync(found.path).mtimeMs]);
    assert.equal(config.model, `sha256-${w.catSha}`);
    assert.deepEqual(w.hashed, [], "sha Ollama — из имени блоба");
    assert.deepEqual(w.serverCalls, ["ensure"]);
    assert.ok(!existsSync(modelsRoot(w.env)), "ничего не скопировано в папку моделей панели");
    // Сверка записана сразу: первый запуск не считает гигабайты.
    assert.equal(JSON.parse(readFileSync(modelCheckFile(w.env), "utf8")).sha256, w.catSha);
    const checked = await checkModel(readConfig(w.env), w.env, { hash: async () => { throw new Error("пересчёт не нужен"); } });
    assert.deepEqual([checked.path, checked.verified, checked.external], [found.path, true, true]);
    const view = localModelsStatus({ env: w.env, catalog: w.catalog }).config.external;
    assert.deepEqual(view, { source: "ollama", name: "hf.co/unsloth/Catalog-GGUF:Q4_K_M", size: w.catalogFile.length, catalogId: "cat", state: "present" });
    assert.ok(!JSON.stringify(view).includes(w.root), "путь странице не отдаётся");
  } finally { w.cleanup(); }
});

test("LM Studio: sha считается при выборе — совпал с каталогом или своя модель (шаблон из файла, окно по памяти)", async () => {
  const w = world();
  try {
    const list = await w.find();
    const same = list.find((f) => f.source === "lmstudio" && f.catalogId === "cat");
    const steps = [];
    await useExternalModel(w.opts({ found: same, enable: true, onProgress: (p) => steps.push(p) }));
    assert.deepEqual(w.hashed, [same.path], "размер как у каталога — один подсчёт при выборе");
    assert.equal(readConfig(w.env).modelId, "cat");
    assert.ok(steps.some((p) => p.step === "check" && p.done === same.size && p.total === same.size), "ход подсчёта — в байтах");
    // «Включить» снова: тот же файл, те же размер и время — записанный sha, без пересчёта.
    w.hashed.length = 0;
    await useExternalModel(w.opts({ found: { ...same }, enable: true }));
    assert.deepEqual(w.hashed, [], "повторное включение не считает гигабайты");
    // Файл изменился — считается снова.
    utimesSync(same.path, new Date(), new Date(Date.now() + 10_000));
    await useExternalModel(w.opts({ found: { ...same }, enable: true }));
    assert.deepEqual(w.hashed, [same.path]);

    // Размер не как у каталога — своя модель без подсчёта.
    const phi = join(w.lm, "phi.gguf");
    writeFileSync(phi, chat("Phi", { tail: "phi weights, other size" }));
    w.hashed.length = 0;
    const phiFound = (await w.find()).find((f) => f.path === phi);
    assert.equal(phiFound.catalogId, null);
    await useExternalModel(w.opts({ found: phiFound, enable: true }));
    assert.deepEqual(w.hashed, [], "своя модель не по размеру каталога — sha не считается");
    assert.deepEqual([readConfig(w.env).modelSha256, readConfig(w.env).template], [null, "model"], "сверка своей — по размеру и времени");

    w.hashed.length = 0;
    const own = list.find((f) => f.name.startsWith("lmstudio-community/"));
    const result = await useExternalModel(w.opts({ found: own, enable: true }));
    assert.deepEqual([result.catalogId, result.verified, result.contextSize], [null, false, 32768], "размер как у каталога, а sha другой — своя");
    const config = readConfig(w.env);
    assert.deepEqual([config.template, config.modelId, config.model, config.modelSource, config.modelSha256], ["model", "mistral-7b-q4_k_m", "Mistral_7B__Q4_K_M_.gguf", "lmstudio", sha(w.mistral)]);
    assert.equal(config.modelPath, own.path);
    assert.deepEqual(w.hashed, [own.path]);
  } finally { w.cleanup(); }
});

test("использовать нельзя: не GGUF, файла уже нет, короткое окно, не помещается — причина ключом, на двух языках", async () => {
  const w = world();
  try {
    const own = (await w.find()).find((f) => f.name === "qwen3:8b");
    const fail = (found, extra) => useExternalModel(w.opts({ found, enable: true, ...extra })).then(() => null, (e) => e);
    assert.equal((await fail({ ...own, path: join(w.root, "нет.gguf") })).code, "external_missing");
    const junk = join(w.root, "junk.gguf");
    writeFileSync(junk, "not gguf");
    assert.equal((await fail({ ...own, path: junk, sha256: null })).code, "external_not_gguf");
    const short = join(w.root, "short.gguf");
    writeFileSync(short, chat("Tiny", { ctx: 4096 }));
    const e = await fail({ ...own, path: short, sha256: null });
    assert.equal(e.code, "external_small_context");
    // Машина с 8 ГБ без видеокарты: под модель с окном агента памяти нет.
    const tooBig = await fail(own, { hardware: { ...HW, memory: { totalBytes: 8 * GiB, availableBytes: 4 * GiB, limitBytes: null }, gpus: [] } });
    assert.equal(tooBig.code, "external_no_fit");
    assert.ok(tooBig.params.need > 0 && tooBig.params.have >= 0);
    assert.ok(!existsSync(configFile(w.env)), "настройка не тронута");
    for (const lang of ["ru", "en"]) {
      for (const err of [e, tooBig, await fail({ ...own, path: junk, sha256: null })]) {
        const text = messageOf(err, translator(lang));
        assert.ok(text && !text.includes("{") && !text.startsWith("models."), `${lang}: ${text}`);
      }
    }
  } finally { w.cleanup(); }
});

// --- проверка перед запуском и сервер моделей ---------------------------------------------------

test("пропал или подменён: checkModel — external_missing / external_changed, в карточке — missing / changed", async () => {
  const w = world();
  try {
    const own = (await w.find()).find((f) => f.name.startsWith("lmstudio-community/"));
    await useExternalModel(w.opts({ found: own, enable: true }));
    const kind = (config) => checkModel(config, w.env, { hash: async (p) => sha(readFileSync(p)) }).then(() => "ok", (err) => err.kind);
    assert.equal(await kind(readConfig(w.env)), "ok");
    // Тот же размер, другое содержимое и время — sha не сошёлся.
    const other = Buffer.from(w.mistral);
    other[other.length - 1] ^= 1;
    writeFileSync(own.path, other);
    utimesSync(own.path, new Date(), new Date(Date.now() + 5000));
    assert.equal(await kind(readConfig(w.env)), "external_changed");
    writeFileSync(own.path, Buffer.concat([w.mistral, Buffer.from("more")]));
    assert.equal(await kind(readConfig(w.env)), "external_changed", "другой размер — без подсчёта");
    assert.equal(localModelsStatus({ env: w.env, catalog: w.catalog }).config.external.state, "changed");
    rmSync(own.path);
    assert.equal(await kind(readConfig(w.env)), "external_missing");
    assert.equal(localModelsStatus({ env: w.env, catalog: w.catalog }).config.external.state, "missing");
    const err = await checkModel(readConfig(w.env), w.env).catch((x) => x);
    for (const lang of ["ru", "en"]) assert.match(messageOf(err, translator(lang)), /LM Studio/);
  } finally { w.cleanup(); }
});

test("сервер моделей запускает файл Ollama по его пути, со своим шаблоном файла; файл пропал — ошибка external_missing, движок не запускается", { timeout: 60_000 }, async () => {
  const w = world();
  const handles = [];
  try {
    const own = (await w.find()).find((f) => f.name === "qwen3:8b");
    await useExternalModel(w.opts({ found: own, enable: true }));
    const d = await runDaemon({ env: w.env, hardware: { ...HW, platform: process.platform }, onExitHook: false, engineOptions: { backoffMs: [100], pollMs: 50, healthMs: 200, memoryMs: 60_000 } });
    handles.push(d);
    await until(() => d.status().state === "ready", "движок готов");
    const record = () => readFileSync(w.env.FAKE_LLAMA_RECORD, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const argv = record().at(-1).argv;
    assert.equal(argv[argv.indexOf("-m") + 1], own.path, "модель — по пути Ollama, без копии");
    assert.ok(!argv.includes("--chat-template-file"), "своя модель — шаблон из самого файла");
    assert.ok(argv.includes("--jinja"));
    assert.deepEqual([d.status().model.id, d.status().model.source, d.status().model.verified], ["qwen3:8b", "ollama", true]);
    // Ollama удалил модель — следующий запуск отказывает понятно, движок не стартует.
    await d.stop();
    handles.length = 0;
    const runs = record().length;
    rmSync(own.path);
    const d2 = await runDaemon({ env: w.env, hardware: { ...HW, platform: process.platform }, onExitHook: false, engineOptions: { backoffMs: [100], pollMs: 50, healthMs: 200, memoryMs: 60_000 } });
    handles.push(d2);
    await until(() => d2.status().state === "failed", "отказ");
    assert.equal(d2.status().lastError.kind, "external_missing");
    await sleep(200);
    assert.equal(record().length, runs, "движок не запускался");
  } finally {
    for (const h of handles) await h.stop?.().catch(() => {});
    await stopModelServer(w.env).catch(() => {});
    w.cleanup();
  }
});

test("командная строка: шаблон «model» — без --chat-template-file; отпечаток прежних настроек не сменился (запись об откате CUDA цела)", () => {
  const args = engineArgs({ modelPath: "/o/blob", port: 1, template: null, contextSize: 16384, parallel: 1, threads: 2, sleepIdleSeconds: 300, backend: "cpu" });
  assert.ok(!args.includes("--chat-template-file") && args.includes("--jinja"));
  const legacy = ["engine", "fallbackEngine", "model", "modelSha256", "modelsDir", "template", "contextSize", "parallel", "threads", "device", "sleepIdleSeconds", "cacheRamMiB"];
  const c = { engine: "b1-cuda", fallbackEngine: "b1-vulkan", model: "m.gguf", template: "qwen35-panel", contextSize: 32768, parallel: 1 };
  assert.equal(engineConfigKey(c), sha(JSON.stringify(legacy.map((f) => c[f] ?? null))).slice(0, 16));
  assert.notEqual(engineConfigKey({ ...c, modelPath: "/o/blob" }), engineConfigKey(c), "другой файл — другой отпечаток");
});

// --- забыть ------------------------------------------------------------------------------------

test("«Забыть модель»: сервер выключен, путь забыт, файл Ollama цел; стоит модель каталога — настройка снова на ней; удаление модели и движка внешний файл не трогают", async () => {
  const w = world();
  try {
    // Модель каталога стоит в папке панели.
    mkdirSync(modelsRoot(w.env), { recursive: true });
    writeFileSync(join(modelsRoot(w.env), "cat.gguf"), w.catalogFile);
    const own = (await w.find()).find((f) => f.name === "qwen3:8b");
    await useExternalModel(w.opts({ found: own, enable: true }));
    const before = readFileSync(own.path);
    await removeLocalModel({ env: w.env, catalog: w.catalog, what: "external", server: { ...w.server, alive: () => true } });
    assert.deepEqual(readFileSync(own.path), before, "файл Ollama не тронут");
    const config = JSON.parse(readFileSync(configFile(w.env), "utf8"));
    assert.equal(config.modelPath, undefined);
    assert.deepEqual([config.enabled, config.model, config.modelId, config.template], [false, "cat.gguf", "cat", "qwen35-panel"], "снова модель каталога, выключена");
    assert.ok(w.serverCalls.includes("stop"));

    // Удаление модели каталога, когда папка моделей задана руками на папку LM Studio с тем же именем.
    const lmFile = join(w.lm, "cat.gguf");
    writeFileSync(lmFile, w.catalogFile);
    const lmFound = { ...(await w.find()).find((f) => f.path === lmFile) };
    await useExternalModel(w.opts({ found: lmFound, enable: true }));
    const cfg = JSON.parse(readFileSync(configFile(w.env), "utf8"));
    writeFileSync(configFile(w.env), JSON.stringify({ ...cfg, modelsDir: w.lm }));
    await removeLocalModel({ env: w.env, catalog: w.catalog, what: "model", model: "cat", server: w.server });
    assert.ok(existsSync(lmFile), "внешний файл под именем модели каталога не стёрт");
    await removeLocalModel({ env: w.env, catalog: w.catalog, what: "engine", server: w.server });
    assert.ok(existsSync(lmFile) && existsSync(own.path), "удаление движка внешних файлов не касается");
  } finally { w.cleanup(); }
});

// --- веб-панель ----------------------------------------------------------------------------------

test("API: список без путей, «Использовать» по id (400, 404, 409), «Включить» — тот же выбор по пути, пропал — 409, «Забыть» — what: external", async () => {
  const { startServer } = await import("../web-panel/server.mjs");
  const { launchAuthorization } = await import("../web-panel/auth.mjs");
  const w = world();
  const calls = [];
  let list = await w.find();
  let release = null;
  const localModels = {
    catalog: () => w.catalog, recommend, detect: async () => HW, external: async () => list,
    status: (o) => localModelsStatus({ ...o, catalog: w.catalog }), server: () => ({ enabled: false, running: false }),
    needs: () => ({ freeBytes: null, models: [] }), acceleration: () => null,
    install: async () => ({}), remove: async (o) => { calls.push({ remove: o.what }); }, disable: async () => {},
    useExternal: (o) => new Promise((ok) => { calls.push({ use: o.found.path, enable: o.enable }); o.onProgress({ step: "check", done: 0, total: 1 }); release = () => ok({ external: true }); }),
  };
  const secret = "model-import-test-secret-123456";
  const { server, port } = await startServer({ env: w.env, port: 0, secret, ...cleanPanelOptions(), localModels, startSupervisor: async () => {} });
  const call = (method, path, { body, headers = {} } = {}) => fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: { Host: `127.0.0.1:${port}`, ...(body ? { "Content-Type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, redirect: "manual",
  }).then(async (res) => ({ status: res.status, headers: res.headers, json: await res.json().catch(() => null) }));
  try {
    const issued = await call("POST", "/api/launch-code", { headers: { Authorization: launchAuthorization(secret).header } });
    const url = new URL(issued.json.url);
    const res = await call("GET", url.pathname + url.search);
    const headers = { Cookie: res.headers.get("set-cookie").split(";")[0], "X-CSRF-Token": /#k=([A-Za-z0-9_-]+)$/.exec(res.headers.get("location"))[1], Origin: `http://127.0.0.1:${port}` };
    const view = await call("GET", "/api/local-models", { headers });
    assert.equal(view.json.external.length, list.length);
    assert.ok(!JSON.stringify(view.json).includes(w.root), "пути не отдаются");
    const qwen = view.json.external.find((m) => m.name === "qwen3:8b");
    assert.deepEqual(Object.keys(qwen).sort(), ["catalogId", "id", "inUse", "info", "name", "size", "source", "verified", "verifiedBy"]);
    assert.deepEqual(qwen.info, { architecture: "llama", title: "Qwen3 8B", sizeLabel: "8B", quant: "Q4_K_M" });
    assert.equal((await call("POST", "/api/local-models/use", { headers: { Cookie: headers.Cookie, Origin: headers.Origin }, body: { id: qwen.id } })).status, 403, "без CSRF — нет");
    assert.equal((await call("POST", "/api/local-models/use", { headers, body: { id: "../../etc" } })).status, 400);
    assert.equal((await call("POST", "/api/local-models/use", { headers, body: { id: "0123456789abcdef" } })).status, 404);
    const started = await call("POST", "/api/local-models/use", { headers, body: { id: qwen.id } });
    assert.equal(started.status, 200);
    assert.deepEqual([started.json.job.running, started.json.job.kind, started.json.job.name, started.json.job.source], [true, "external", "qwen3:8b", "ollama"]);
    assert.deepEqual(calls.at(-1), { use: list.find((m) => m.id === qwen.id).path, enable: true }, "находка — по id, путь знает только сервер");
    assert.equal((await call("POST", "/api/local-models/use", { headers, body: { id: qwen.id } })).status, 409, "один ход за раз");
    release();
    await sleep(50);
    assert.equal((await call("GET", "/api/local-models", { headers })).json.job.step, "done");

    // «Включить» с внешней моделью в настройке — тот же выбор по пути; файла уже нет — 409 с причиной.
    mkdirSync(join(configFile(w.env), ".."), { recursive: true });
    const chosen = list.find((m) => m.id === qwen.id);
    writeFileSync(configFile(w.env), JSON.stringify({ enabled: false, engine: "b1-vulkan", model: "x.gguf", template: "model", modelPath: chosen.path, modelSource: "ollama", modelName: "qwen3:8b", modelSize: chosen.size }));
    assert.equal((await call("GET", "/api/local-models", { headers })).json.external.find((m) => m.id === qwen.id).inUse, true);
    const again = await call("POST", "/api/local-models/server", { headers, body: { enabled: true } });
    assert.equal(again.status, 200);
    assert.deepEqual(calls.at(-1), { use: chosen.path, enable: true });
    release();
    await sleep(50);
    // Поиск больше не доходит до файла (сменили OLLAMA_MODELS, предел обхода), а файл на месте —
    // «Включить» собирает находку из настройки и работает.
    list = list.filter((m) => m.id !== qwen.id);
    const unreachable = await call("POST", "/api/local-models/server", { headers, body: { enabled: true } });
    assert.equal(unreachable.status, 200);
    assert.deepEqual(calls.at(-1), { use: chosen.path, enable: true });
    release();
    await sleep(50);
    rmSync(chosen.path);
    const gone = await call("POST", "/api/local-models/server", { headers, body: { enabled: true } });
    assert.equal(gone.status, 409);
    assert.match(gone.json.error, /qwen3:8b.*Ollama|Ollama.*qwen3:8b/);
    assert.equal((await call("POST", "/api/local-models/remove", { headers, body: { what: "external" } })).status, 200);
    assert.deepEqual(calls.at(-1), { remove: "external" });
  } finally { server.close(); w.cleanup(); }
});
