// Установка локальной модели в один клик (console-core/model-install.mjs, docs/АРХИТЕКТУРА.md,
// «Установка локальной модели»): каталог закреплён на тег и коммиты, совет по железу, скачивание
// с запасным адресом, перенаправлением, обрывом и докачкой по свежей ссылке, чужой sha, нехватка
// места, отмена, проба и откат Vulkan → CPU, отметка движка последней, настройка сервера моделей,
// удаление, чужие модели Ollama и LM Studio, «не спать», API веб-панели.
//
// Сеть — настоящий HTTP на 127.0.0.1 (Range, 302, обрыв сокета), архив движка собирается в
// тесте, проба движка подставная; всё пишется только во временную папку. Гигабайтных моделей
// тест не качает.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import test from "node:test";

import { download } from "../console-core/download.mjs";
import { TARGET_BACKENDS } from "../console-core/hardware.mjs";
import {
  diskNeed, disableModelServer, findExternalModels, installLocalModel, installNeeds, keepAwakeCommand, localModelsStatus, memoryNeed, readCatalog, recommend, removeLocalModel, writeServerConfig,
} from "../console-core/model-install.mjs";
import { checkModel, configFile, enginesRoot, modelsRoot, readConfig, readEngineMarker, TEMPLATES_DIR, verifyEngine } from "../console-core/model-server/index.mjs";

const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const GiB = 1024 ** 3;
const tarBin = process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
const inside = (root, path) => { const rel = relative(resolve(root), resolve(path)); return rel && !rel.startsWith("..") && !rel.includes(`..${sep}`) && !/^[a-zA-Z]:/.test(rel); };

// --- железо ---------------------------------------------------------------------------------

function machine({ platform = "linux", arch = "x64", ram = 32, gpu = null, libc = { family: "glibc", version: "2.39" } } = {}) {
  return {
    platform, cpu: { arch, nodeArch: arch, physicalCores: 8, logicalCores: 16 },
    memory: { totalBytes: ram * GiB, availableBytes: ram * 0.6 * GiB, limitBytes: null },
    gpus: gpu ? [{ integrated: false, unifiedMemory: false, driver: "617.14", computeCap: "8.9", ...gpu }] : [],
    libc: platform === "linux" ? libc : null,
  };
}
const nvidia = (gb) => ({ vendor: "nvidia", name: "NVIDIA GeForce RTX", vramBytes: gb * GiB });

// --- подставной интернет ---------------------------------------------------------------------
//
// /gh-bad/* — 404 (первый адрес движка), /gh/* — архивы; /hf/<файл> — 302 на /cdn/<файл>?sig=N,
// подпись одноразовая (как короткоживущая ссылка CDN). drop[файл] = N — первый ответ CDN рвётся
// после N байт; slow[файл] — отдаёт кусок и ждёт (для отмены).

async function fakeNet(files) {
  const calls = [];
  const signatures = new Set();
  const drop = {};
  const slow = {};
  let sig = 0;
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const range = req.headers.range ?? "";
    calls.push({ path: url.pathname, sig: url.searchParams.get("sig"), range });
    const send = (body, name) => {
      const m = /^bytes=(\d+)-$/.exec(range);
      const from = m ? Number(m[1]) : 0;
      if (from > body.length) { res.writeHead(416); res.end(); return; }
      const slice = body.subarray(from);
      res.writeHead(m ? 206 : 200, { "content-length": slice.length, ...(m ? { "content-range": `bytes ${from}-${body.length - 1}/${body.length}` } : {}) });
      if (drop[name] != null) {
        const cut = drop[name];
        delete drop[name];
        res.write(slice.subarray(0, cut), () => setTimeout(() => req.socket.destroy(), 20));
        return;
      }
      if (slow[name]) { res.write(slice.subarray(0, 1024)); return; } // и ждать, пока клиент не уйдёт
      res.end(slice);
    };
    let m;
    if (url.pathname.startsWith("/gh-bad/")) { res.writeHead(404); res.end("no"); return; }
    if ((m = /^\/gh\/(.+)$/.exec(url.pathname)) && files[m[1]]) { send(files[m[1]], m[1]); return; }
    if ((m = /^\/hf\/(.+)$/.exec(url.pathname)) && files[m[1]]) {
      const s = String(++sig);
      signatures.add(s);
      res.writeHead(302, { location: `/cdn/${m[1]}?sig=${s}` });
      res.end();
      return;
    }
    if ((m = /^\/cdn\/(.+)$/.exec(url.pathname)) && files[m[1]]) {
      const s = url.searchParams.get("sig");
      if (!signatures.delete(s)) { res.writeHead(403); res.end("expired"); return; }
      send(files[m[1]], m[1]);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, calls, drop, slow, close: () => { for (const s of sockets) s.destroy(); return new Promise((ok) => server.close(ok)); } };
}

/** Мир: временная папка, архивы движка (vulkan, cpu), две маленькие модели, каталог, сеть. */
async function world() {
  const root = mkdtempSync(join(tmpdir(), "ac-model-install-"));
  const env = { ...process.env, AGENT_CONSOLE_HOME: join(root, "data", "panel"), USERPROFILE: root, HOME: root };
  delete env.OLLAMA_MODELS;
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  const archive = (backend) => {
    const src = join(root, `src-${backend}`, "llama-b13368");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "llama-server"), `fake ${backend} engine`);
    writeFileSync(join(src, "libggml.so.1.3.0"), `fake ${backend} lib`);
    writeFileSync(join(src, "LICENSE"), "MIT");
    if (process.platform !== "win32") symlinkSync("libggml.so.1.3.0", join(src, "libggml.so.1"));
    const file = join(root, `${backend}.tar.gz`);
    execFileSync(tarBin, ["-czf", file, "-C", join(root, `src-${backend}`), "llama-b13368"]);
    return readFileSync(file);
  };
  const vulkan = archive("vulkan");
  const cpu = archive("cpu");
  const big = Buffer.alloc(300_000);
  for (let i = 0; i < big.length; i++) big[i] = (i * 7) % 251;
  const small = Buffer.from("small model ".repeat(5000));
  const net = await fakeNet({ "vulkan.tar.gz": vulkan, "cpu.tar.gz": cpu, "big.gguf": big, "small.gguf": small });
  const catalog = {
    version: 1,
    engine: {
      name: "llama.cpp", build: "b13368", license: "MIT", base: [`${net.base}/gh-bad/`, `${net.base}/gh/`],
      targets: { "linux-x64": { vulkan: [["vulkan.tar.gz", sha(vulkan), vulkan.length]], cpu: [["cpu.tar.gz", sha(cpu), cpu.length]] } },
    },
    models: [
      { id: "big", name: "Big", role: "default", file: "big.gguf", size: big.length, sha256: sha(big), template: "qwen35-panel", contextSize: 32768, kvBytesPerToken: 0, urls: [`${net.base}/hf/big.gguf`] },
      { id: "small", name: "Small", role: "use_anyway", file: "small.gguf", size: small.length, sha256: sha(small), template: "qwen35-panel", contextSize: 32768, kvBytesPerToken: 0, urls: [`${net.base}/hf/small.gguf`] },
    ],
  };
  const probes = [];
  const probe = async ({ server, dir, backend }) => {
    probes.push({ backend, markerAtProbe: existsSync(join(dir, "installed.json")), server });
    return { version: "version: 1.2.0-dev (build 13368, commit 7b923e60a)", devices: backend === "vulkan" ? "Available devices:\n  Vulkan0: AMD Radeon RX 7800 XT (16368 MiB, 16000 MiB free)" : "Available devices:" };
  };
  const awake = { started: 0, stopped: 0 };
  const serverCalls = [];
  const fakeServer = {
    alive: () => false, ensure: () => { serverCalls.push("ensure"); return "started"; }, reload: async () => { serverCalls.push("reload"); },
    stop: async () => { serverCalls.push("stop"); return true; }, status: () => ({}),
  };
  const opts = (extra = {}) => ({
    env, catalog, hardware: machine({ gpu: { vendor: "amd", name: "AMD Radeon RX 7800 XT", vramBytes: 16 * GiB } }), platform: process.platform,
    probe, freeBytes: () => 1e15, retryDelayMs: 10, server: fakeServer,
    awake: () => { awake.started++; return () => { awake.stopped++; }; }, ...extra,
  });
  return {
    root, env, catalog, net, probes, awake, serverCalls, fakeServer, opts, big, small,
    cleanup: async () => { await net.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

// --- каталог --------------------------------------------------------------------------------

test("каталог: сборка закреплена тегом ggml-org, у каждой части sha256 и размер; модели — с коммита HF; цели как в hardware.mjs", () => {
  const catalog = readCatalog();
  const { engine, models } = catalog;
  assert.match(engine.build, /^b\d+$/);
  assert.match(engine.commit, /^[0-9a-f]{40}$/);
  assert.deepEqual(engine.base, [`https://github.com/ggml-org/llama.cpp/releases/download/${engine.build}/`]);
  for (const [target, backends] of Object.entries(engine.targets)) {
    assert.ok(target in TARGET_BACKENDS, target);
    for (const [backend, archives] of Object.entries(backends)) {
      assert.ok(TARGET_BACKENDS[target].includes(backend), `${target} ${backend}`);
      for (const [file, hash, size] of archives) {
        assert.ok(file.startsWith(`llama-${engine.build}-bin-`), file);
        assert.match(hash, /^[0-9a-f]{64}$/, file);
        assert.ok(Number.isInteger(size) && size > 1e6, file);
      }
    }
  }
  // MVP (PLAN 5.6): Vulkan на Windows и Linux, Metal, CPU; CUDA — позже.
  for (const [target, need] of [["win32-x64", ["vulkan", "cpu"]], ["linux-x64", ["vulkan", "cpu"]], ["darwin-arm64", ["metal"]], ["win32-arm64", ["cpu"]], ["linux-arm64", ["cpu"]]]) {
    assert.deepEqual(Object.keys(engine.targets[target]).sort(), need.sort(), target);
  }
  assert.ok(!engine.targets["darwin-x64"], "Intel Mac — сборки нет");
  assert.equal(new Set(models.map((m) => m.id)).size, models.length);
  assert.deepEqual(models.filter((m) => m.role === "default").map((m) => m.id), ["qwen3.5-9b"], "по умолчанию — 9B (PLAN 5.9)");
  assert.deepEqual(models.filter((m) => m.role === "use_anyway").map((m) => m.id), ["qwen3.5-4b"], "4B — только «всё равно»");
  for (const m of models) {
    assert.match(m.commit, /^[0-9a-f]{40}$/, m.id);
    assert.match(m.sha256, /^[0-9a-f]{64}$/, m.id);
    assert.ok(Number.isInteger(m.size) && m.size > 1e9, m.id);
    assert.ok(m.urls.length && m.urls.every((u) => u === `https://huggingface.co/${m.repo}/resolve/${m.commit}/${m.file}`), m.id);
    assert.ok(/\.gguf$/.test(m.file) && m.license && m.contextSize >= 16384 && m.kvBytesPerToken > 0, m.id);
    assert.ok(existsSync(join(TEMPLATES_DIR, `${m.template}.jinja`)), `шаблон ${m.template}`);
  }
});

test("совет по железу: 9B, где влезает (видеокарта, иначе процессор); 4B — никогда не по умолчанию; недоступное — с причиной", () => {
  const catalog = readCatalog();
  const pick = (hw) => { const r = recommend(hw, catalog); return r.recommended ? `${r.recommended.model}@${r.recommended.backend}` : `none:${r.reason ?? "fits"}`; };
  assert.equal(pick(machine({ platform: "win32", gpu: nvidia(16) })), "qwen3.5-9b@vulkan");
  assert.equal(pick(machine({ platform: "win32", ram: 32, gpu: nvidia(8) })), "qwen3.5-9b@cpu", "в 8 ГБ видеопамяти 9B с окном не влезает — процессор");
  assert.equal(recommend(machine({ platform: "win32", ram: 32, gpu: nvidia(8) }), catalog).models.find((m) => m.id === "qwen3.5-4b").backend, "vulkan", "4B влезла бы в видеокарту — но только «всё равно»");
  assert.equal(pick(machine({ platform: "linux", ram: 16 })), "qwen3.5-9b@cpu");
  const weak = recommend(machine({ platform: "linux", ram: 8 }), catalog);
  assert.equal(weak.recommended, null);
  assert.equal(weak.available, true, "не тупик: «всё равно маленькую» с цифрами");
  assert.ok(weak.models.every((m) => m.fits === false && m.memoryBytes > m.budgetBytes));
  assert.equal(pick(machine({ platform: "darwin", arch: "arm64", ram: 16, gpu: { vendor: "apple", name: "Apple M3", vramBytes: null, unifiedMemory: true, integrated: true } })), "qwen3.5-9b@metal");
  assert.equal(pick(machine({ platform: "darwin", arch: "x64" })), "none:intel_mac");
  assert.equal(pick(machine({ platform: "win32", arch: "arm64", ram: 32, gpu: { vendor: "qualcomm", name: "Adreno", vramBytes: 0, integrated: true } })), "qwen3.5-9b@cpu");
  assert.equal(pick(machine({ platform: "linux", libc: { family: "musl" } })), "none:musl");
  const m9 = catalog.models.find((m) => m.id === "qwen3.5-9b");
  assert.equal(memoryNeed(m9), m9.size + 32768 * 32768 + GiB, "файл + KV на окно + 1 ГБ");
  assert.equal(diskNeed(100), 110 + 10 * GiB, "место = файл + 10 % + 10 ГБ");
});

// --- установка ------------------------------------------------------------------------------

test("установка: запасной адрес движка, 302 HF, sha, распаковка, проба до отметки, отметка последней; настройка выключена без просьбы; повтор ничего не качает", async () => {
  const w = await world();
  try {
    const steps = new Set();
    const result = await installLocalModel(w.opts({ model: "big", onProgress: (p) => steps.add(p.step) }));
    assert.deepEqual([result.backend, result.engine, result.fallbackFrom, result.enabled], ["vulkan", "b13368-vulkan", null, false]);
    assert.deepEqual([...steps], ["engine", "check", "model", "config"]);
    assert.ok(w.net.calls.some((c) => c.path === "/gh-bad/vulkan.tar.gz") && w.net.calls.some((c) => c.path === "/gh/vulkan.tar.gz"), "первый адрес — 404, второй");
    assert.deepEqual(w.probes.map((p) => [p.backend, p.markerAtProbe]), [["vulkan", false]], "проба — до отметки");
    const dir = join(enginesRoot(w.env), "b13368-vulkan");
    const marker = readEngineMarker(dir);
    assert.equal(marker.server, "llama-b13368/llama-server");
    assert.ok(marker.files["llama-b13368/libggml.so.1.3.0"] && marker.files["llama-b13368/LICENSE"]);
    assert.equal(marker.probe.devices[0].id, "Vulkan0");
    await verifyEngine(dir); // формат, который сверяет сервер моделей перед каждым запуском
    assert.ok(!existsSync(join(enginesRoot(w.env), "downloads", "vulkan.tar.gz")), "архив после распаковки убран");
    const modelPath = join(modelsRoot(w.env), "big.gguf");
    assert.deepEqual(readFileSync(modelPath), w.big);
    const config = readConfig(w.env);
    assert.deepEqual([config.enabled, config.engine, config.model, config.modelId, config.modelSha256, config.template], [false, "b13368-vulkan", "big.gguf", "big", w.catalog.models[0].sha256, "qwen35-panel"]);
    assert.equal((await checkModel({ ...config, modelsDir: null }, w.env, { hash: async () => { throw new Error("пересчитывать не нужно"); } })).verified, true, "sha модели запомнен — сервер не пересчитывает 6 ГБ");
    assert.deepEqual(w.serverCalls, [], "без enable сервер не трогается");
    assert.deepEqual([w.awake.started, w.awake.stopped], [1, 1]);

    const before = w.net.calls.length;
    const again = await installLocalModel(w.opts({ model: "big", enable: true }));
    assert.equal(w.net.calls.length, before, "всё стоит — ничего не качается");
    assert.equal(again.reusedEngine, true);
    assert.equal(readConfig(w.env).enabled, true);
    assert.deepEqual(w.serverCalls, ["ensure"]);
    const status = localModelsStatus({ env: w.env, catalog: w.catalog });
    assert.deepEqual(status.engines.map((e) => [e.dir, e.backend, e.current]), [["b13368-vulkan", "vulkan", true]]);
    assert.deepEqual(status.models.map((m) => [m.id, m.state, m.active]), [["big", "installed", true], ["small", "none", false]]);

    // Ничего не записано вне временной папки.
    for (const p of [dir, modelPath, configFile(w.env), enginesRoot(w.env), modelsRoot(w.env)]) assert.ok(inside(w.root, p), p);
  } finally { await w.cleanup(); }
});

test("Vulkan не видит устройства — тот же путь с CPU-сборкой; обрыв сети — не откат", async () => {
  const w = await world();
  try {
    const probe = async (x) => ({ version: "version: 1.2.0-dev (build 13368, commit 7b923e60a)", devices: x.backend === "vulkan" ? "Available devices:" : "" });
    const result = await installLocalModel(w.opts({ model: "big", probe }));
    assert.deepEqual([result.backend, result.fallbackFrom], ["cpu", "vulkan"]);
    assert.ok(!existsSync(join(enginesRoot(w.env), "b13368-vulkan")), "несработавший движок убран");
    assert.equal(readEngineMarker(join(enginesRoot(w.env), "b13368-cpu")).backend, "cpu");
    assert.equal(readConfig(w.env).engine, "b13368-cpu");
    // Чужая сборка в пробе — отказ, не «как-нибудь».
    rmSync(enginesRoot(w.env), { recursive: true, force: true });
    const wrong = async () => ({ version: "version: 1.0.0 (build 9999, commit x)", devices: "" });
    await assert.rejects(installLocalModel(w.opts({ model: "big", probe: wrong, backend: "cpu" })), (e) => e.code === "probe_failed");
    assert.ok(!existsSync(join(enginesRoot(w.env), "b13368-cpu", "installed.json")));
  } finally { await w.cleanup(); }
});

test("обрыв посреди модели: докачка с места обрыва по НОВОЙ подписанной ссылке; старая подпись не годится", async () => {
  const w = await world();
  try {
    w.net.drop["big.gguf"] = 100_000;
    await installLocalModel(w.opts({ model: "big" }));
    const cdn = w.net.calls.filter((c) => c.path === "/cdn/big.gguf");
    const hf = w.net.calls.filter((c) => c.path === "/hf/big.gguf");
    assert.equal(hf.length, 2, "каждая попытка — через исходный адрес (свежая ссылка)");
    assert.deepEqual(cdn.map((c) => c.range), ["", "bytes=100000-"]);
    assert.notEqual(cdn[0].sig, cdn[1].sig);
    assert.deepEqual(readFileSync(join(modelsRoot(w.env), "big.gguf")), w.big);
    // Подпись одноразовая: повтор старой ссылки — 403 (так ведёт себя и CDN после срока).
    assert.equal((await fetch(`${w.net.base}/cdn/big.gguf?sig=${cdn[0].sig}`)).status, 403);
  } finally { await w.cleanup(); }
});

test("чужой sha — файл стёрт, отметки модели и настройки нет; нехватка места — ни одного запроса; нет сборки — причина", async () => {
  const w = await world();
  try {
    const bad = structuredClone(w.catalog);
    bad.models[0].sha256 = "0".repeat(64);
    await assert.rejects(installLocalModel(w.opts({ model: "big", catalog: bad })), (e) => e.code === "bad_file" && e.key === "models.install.error.bad_file");
    const path = join(modelsRoot(w.env), "big.gguf");
    assert.ok(!existsSync(path) && !existsSync(`${path}.part`));
    assert.equal(readConfig(w.env), null, "настройка не записана");
    assert.ok(existsSync(join(enginesRoot(w.env), "b13368-vulkan", "installed.json")), "движок сам по себе цел");

    const w2 = await world();
    try {
      await assert.rejects(installLocalModel(w2.opts({ model: "big", freeBytes: () => 5 * GiB })), (e) => e.code === "no_space" && e.params.need > 10 && e.params.free === 5.4);
      assert.equal(w2.net.calls.length, 0);
      await assert.rejects(installLocalModel(w2.opts({ model: "big", hardware: machine({ platform: "win32", gpu: nvidia(16) }) })), (e) => e.code === "no_build");
      await assert.rejects(installLocalModel(w2.opts({ model: "big", hardware: machine({ platform: "darwin", arch: "x64" }) })), (e) => e.code === "intel_mac");
      await assert.rejects(installLocalModel(w2.opts({ model: "nope" })), (e) => e.code === "unknown_model");
    } finally { await w2.cleanup(); }
  } finally { await w.cleanup(); }
});

test("4B — только «всё равно»: без anyway отказ, с anyway ставится", async () => {
  const w = await world();
  try {
    await assert.rejects(installLocalModel(w.opts({ model: "small" })), (e) => e.code === "not_recommended");
    assert.equal(w.net.calls.length, 0);
    const r = await installLocalModel(w.opts({ model: "small", anyway: true }));
    assert.equal(r.model, "small");
  } finally { await w.cleanup(); }
});

test("отмена: ход останавливается, .part остаётся, следующая установка докачивает", async () => {
  const w = await world();
  try {
    w.net.slow["big.gguf"] = true;
    const abort = new AbortController();
    const run = installLocalModel(w.opts({ model: "big", signal: abort.signal, onProgress: (p) => { if (p.step === "model" && p.done > 0) abort.abort(); } }));
    await assert.rejects(run, (e) => e.code === "cancelled");
    assert.deepEqual([w.awake.started, w.awake.stopped], [1, 1], "«не спать» снят и при отмене");
    const part = join(modelsRoot(w.env), "big.gguf.part");
    assert.ok(existsSync(part) && statSync(part).size > 0);
    delete w.net.slow["big.gguf"];
    const have = statSync(part).size;
    await installLocalModel(w.opts({ model: "big" }));
    assert.equal(w.net.calls.filter((c) => c.path === "/cdn/big.gguf").at(-1).range, `bytes=${have}-`);
    assert.deepEqual(readFileSync(join(modelsRoot(w.env), "big.gguf")), w.big);
  } finally { await w.cleanup(); }
});

test("настройка: включённая не подменяется без просьбы; поля владельца сохраняются, device — только у того же движка", async () => {
  const w = await world();
  try {
    const file = configFile(w.env);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify({ enabled: true, engine: "b13368-cpu", model: "other.gguf", template: "qwen35-panel", threads: 6, device: "none", note: "мой" }));
    const r = await installLocalModel(w.opts({ model: "big" }));
    assert.equal(r.configWritten, false);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).model, "other.gguf", "работающая модель не подменена молча");
    await installLocalModel(w.opts({ model: "big", enable: true }));
    const after = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual([after.enabled, after.model, after.engine, after.threads, after.note, "device" in after], [true, "big.gguf", "b13368-vulkan", 6, "мой", false]);
    assert.equal(writeServerConfig(w.env, { engine: "b13368-vulkan", model: w.catalog.models[0], enable: false }), false);
  } finally { await w.cleanup(); }
});

test("удаление: модель в работе — сначала выключить и остановить сервер; движок — целиком; чужие файлы не трогаются", async () => {
  const w = await world();
  try {
    await installLocalModel(w.opts({ model: "big", enable: true }));
    const status = await removeLocalModel({ env: w.env, catalog: w.catalog, what: "model", model: "big", server: w.fakeServer });
    assert.equal(readConfig(w.env).enabled, false);
    assert.ok(w.serverCalls.includes("stop"));
    assert.equal(status.models[0].state, "none");
    await removeLocalModel({ env: w.env, catalog: w.catalog, what: "engine", server: w.fakeServer });
    assert.ok(!existsSync(enginesRoot(w.env)));
    await assert.rejects(removeLocalModel({ env: w.env, catalog: w.catalog, what: "model", model: "../x", server: w.fakeServer }), (e) => e.code === "unknown_model");
  } finally { await w.cleanup(); }
});

test("для страницы: сколько скачать и сколько места — по недостающему; выключение сервера оставляет выбор модели", async () => {
  const w = await world();
  try {
    const rec = recommend(w.opts().hardware, w.catalog);
    const engineBytes = w.catalog.engine.targets["linux-x64"].vulkan[0][2];
    const before = installNeeds({ env: w.env, catalog: w.catalog, rec, freeBytes: () => 123 });
    assert.equal(before.freeBytes, 123);
    const big = before.models.find((m) => m.id === "big");
    assert.deepEqual([big.backend, big.downloadBytes, big.diskBytes], ["vulkan", engineBytes + w.big.length, diskNeed(engineBytes * 2 + w.big.length)]);
    await installLocalModel(w.opts({ model: "big", enable: true }));
    const after = installNeeds({ env: w.env, catalog: w.catalog, rec, freeBytes: () => 123 });
    assert.equal(after.models.find((m) => m.id === "big").downloadBytes, 0, "всё стоит — качать нечего");
    assert.equal(after.models.find((m) => m.id === "small").downloadBytes, w.small.length, "движок тот же — только модель");
    assert.equal(await disableModelServer({ env: w.env, server: w.fakeServer }), true);
    const config = JSON.parse(readFileSync(configFile(w.env), "utf8"));
    assert.deepEqual([config.enabled, config.model], [false, "big.gguf"], "выключен, модель запомнена");
    assert.ok(w.serverCalls.includes("stop"));
    assert.equal(await disableModelServer({ env: w.env, server: w.fakeServer }), false, "уже выключен");
  } finally { await w.cleanup(); }
});

test("Ollama и LM Studio: только список (совпадение с каталогом по sha / размеру), ничего не копируется", async () => {
  const w = await world();
  try {
    const lm = join(w.root, ".lmstudio", "models", "unsloth", "Qwen");
    mkdirSync(lm, { recursive: true });
    writeFileSync(join(lm, "big.gguf"), w.big);
    writeFileSync(join(lm, "mmproj-F16.gguf"), "x");
    const ollama = join(w.root, ".ollama", "models");
    const digest = sha(w.small);
    mkdirSync(join(ollama, "blobs"), { recursive: true });
    writeFileSync(join(ollama, "blobs", `sha256-${digest}`), w.small);
    mkdirSync(join(ollama, "manifests", "registry.ollama.ai", "library", "qwen3.5"), { recursive: true });
    writeFileSync(join(ollama, "manifests", "registry.ollama.ai", "library", "qwen3.5", "4b"), JSON.stringify({ layers: [{ mediaType: "application/vnd.ollama.image.model", digest: `sha256:${digest}` }] }));
    const found = findExternalModels({ env: w.env, catalog: w.catalog, home: w.root });
    assert.deepEqual(found.map((f) => [f.source, f.name, f.catalogId, f.verified]).sort(), [["lmstudio", "unsloth/Qwen/big.gguf", "big", false], ["ollama", "qwen3.5:4b", "small", true]]);
    assert.ok(!existsSync(modelsRoot(w.env)), "ничего не скопировано");
  } finally { await w.cleanup(); }
});

test("не спать: SetThreadExecutionState / caffeinate -w / systemd-inhibit с tail --pid; нет программ — без него", () => {
  const win = keepAwakeCommand({ platform: "win32", pid: 4242, env: { SystemRoot: "C:\\Windows" } });
  assert.equal(win.file, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.match(win.args.at(-1), /SetThreadExecutionState\(\[uint32\]2147483649\)/);
  assert.match(win.args.at(-1), /Get-Process -Id 4242/);
  assert.deepEqual(keepAwakeCommand({ platform: "darwin", pid: 4242 }), { file: "/usr/bin/caffeinate", args: ["-i", "-w", "4242"] });
  const linux = keepAwakeCommand({ platform: "linux", pid: 4242, env: {}, find: (n) => `/usr/bin/${n}` });
  assert.deepEqual([linux.file, ...linux.args.slice(-4)], ["/usr/bin/systemd-inhibit", "/usr/bin/tail", "--pid=4242", "-f", "/dev/null"]);
  assert.equal(keepAwakeCommand({ platform: "linux", pid: 1, env: {}, find: () => null }), null);
});

test("скачивание: 5xx — ещё попытка, 4xx — сразу отказ, сервер продолжил не с того места — заново", async () => {
  const root = mkdtempSync(join(tmpdir(), "ac-download-"));
  try {
    const body = Buffer.from("0123456789".repeat(100));
    let n = 0;
    const flaky = async () => (++n === 1 ? new Response("busy", { status: 503 }) : new Response(body, { status: 200, headers: { "content-length": String(body.length) } }));
    await download("https://x/f", join(root, "a"), sha(body), { fetchImpl: flaky, retries: 2, retryDelayMs: 1 });
    assert.equal(n, 2);
    n = 0;
    const gone = async () => { n++; return new Response("no", { status: 404 }); };
    await assert.rejects(download("https://x/f", join(root, "b"), sha(body), { fetchImpl: gone, retries: 5, retryDelayMs: 1 }), /HTTP 404/);
    assert.equal(n, 1);
    writeFileSync(join(root, "c.part"), body.subarray(0, 300));
    const offset = async () => new Response(body.subarray(100), { status: 206, headers: { "content-length": String(body.length - 100), "content-range": `bytes 100-${body.length - 1}/${body.length}` } });
    const full = async (url, { headers }) => (headers.Range ? offset() : new Response(body, { status: 200, headers: { "content-length": String(body.length) } }));
    // Ответ «с 100» на просьбу «с 300» не дописывается (файл собрался бы неверно) — заново с нуля.
    const asked = [];
    await download("https://x/f", join(root, "c"), sha(body), { fetchImpl: (u, o) => { asked.push(o.headers.Range ?? ""); return full(u, o); } });
    assert.deepEqual(asked, ["bytes=300-", ""]);
    assert.deepEqual(readFileSync(join(root, "c")), body);
    const rates = [];
    await download("https://x/f", join(root, "d"), sha(body), { fetchImpl: full, onProgress: (d, t, r) => rates.push(r) });
    assert.ok(rates.every((r) => typeof r.speed === "number" && "eta" in r));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// --- веб-панель -----------------------------------------------------------------------------

test("веб-панель: каталог, совет и состояние; установка в фоне с ходом, повтор и удаление — 409, отмена; все ошибки на двух языках", async () => {
  const { startServer } = await import("../web-panel/server.mjs");
  const { launchAuthorization } = await import("../web-panel/auth.mjs");
  const root = mkdtempSync(join(tmpdir(), "ac-local-srv-"));
  const env = { ...process.env, AGENT_CONSOLE_HOME: join(root, "panel"), USERPROFILE: root, HOME: root };
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  const calls = [];
  let release;
  const catalog = readCatalog();
  const localModels = {
    catalog: () => catalog, recommend, detect: async () => machine({ platform: "win32", gpu: nvidia(16) }), external: () => [{ source: "ollama", name: "q:4b", path: "/secret/path", size: 1, catalogId: null, verified: false }],
    status: () => ({ engines: [], models: [], config: null }), server: () => ({ enabled: false, running: false }),
    install: (o) => new Promise((ok, fail) => {
      calls.push({ model: o.model, enable: o.enable, anyway: o.anyway, backend: o.backend });
      o.onProgress({ step: "model", done: 50, total: 100, speed: 10, eta: 5 });
      o.signal.addEventListener("abort", () => { const e = new Error("x"); e.code = "cancelled"; e.key = "models.install.error.cancelled"; fail(e); });
      release = () => ok({ model: o.model });
    }),
    remove: async (o) => { calls.push({ remove: o.what }); },
    disable: async () => { calls.push({ disable: true }); },
  };
  const secret = "local-models-test-secret-12345";
  const { server, port } = await startServer({ env, port: 0, secret, localModels });
  const call = (method, path, { body, headers = {} } = {}) => fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: { Host: `127.0.0.1:${port}`, ...(body ? { "Content-Type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, redirect: "manual",
  }).then(async (res) => ({ status: res.status, headers: res.headers, json: await res.json().catch(() => null) }));
  try {
    assert.equal((await call("GET", "/api/local-models")).status, 401, "без входа — нет");
    const issued = await call("POST", "/api/launch-code", { headers: { Authorization: launchAuthorization(secret).header } });
    const url = new URL(issued.json.url);
    const res = await call("GET", url.pathname + url.search);
    const headers = { Cookie: res.headers.get("set-cookie").split(";")[0], "X-CSRF-Token": /#k=([A-Za-z0-9_-]+)$/.exec(res.headers.get("location"))[1], Origin: `http://127.0.0.1:${port}` };
    assert.equal((await call("POST", "/api/local-models/install", { headers: { Cookie: headers.Cookie, Origin: headers.Origin }, body: { model: "qwen3.5-9b" } })).status, 403, "без CSRF — нет");
    const view = await call("GET", "/api/local-models", { headers });
    assert.equal(view.json.recommendation.recommended.model, "qwen3.5-9b");
    assert.equal(view.json.engine.build, catalog.engine.build);
    assert.ok(!JSON.stringify(view.json).includes("/secret/path"), "пути чужих моделей наружу не отдаются");
    assert.equal((await call("POST", "/api/local-models/cancel", { headers, body: {} })).status, 409, "отменять нечего");
    assert.equal((await call("POST", "/api/local-models/install", { headers, body: { model: "../../x" } })).status, 400);
    const started = await call("POST", "/api/local-models/install", { headers, body: { model: "qwen3.5-9b", enable: true } });
    assert.deepEqual([started.json.job.running, started.json.job.step, started.json.job.done, started.json.job.total, started.json.job.eta], [true, "model", 50, 100, 5]);
    assert.deepEqual(calls[0], { model: "qwen3.5-9b", enable: true, anyway: false, backend: null });
    assert.equal((await call("POST", "/api/local-models/install", { headers, body: { model: "qwen3.5-9b" } })).status, 409);
    assert.equal((await call("POST", "/api/local-models/remove", { headers, body: { what: "model", model: "qwen3.5-9b" } })).status, 409, "во время установки не удаляется");
    assert.equal((await call("POST", "/api/local-models/cancel", { headers, body: {} })).json.cancelling, true);
    await new Promise((ok) => setTimeout(ok, 50));
    const cancelled = await call("GET", "/api/local-models", { headers });
    assert.deepEqual([cancelled.json.job.running, cancelled.json.job.step], [false, "cancelled"]);
    assert.ok(cancelled.json.job.error.length > 5, "причина — текстом на языке панели");
    await call("POST", "/api/local-models/install", { headers, body: { model: "qwen3.5-4b", anyway: true } });
    release();
    await new Promise((ok) => setTimeout(ok, 50));
    assert.equal((await call("GET", "/api/local-models", { headers })).json.job.step, "done");
    assert.equal((await call("POST", "/api/local-models/server", { headers, body: { enabled: true } })).status, 409, "включать нечего: модели в настройке нет");
    assert.equal((await call("POST", "/api/local-models/server", { headers, body: { enabled: false } })).status, 200);
    assert.deepEqual(calls.at(-1), { disable: true }, "выключение — настройка и остановка сервера");
    assert.deepEqual(Object.keys(view.json.hardware).sort(), ["cpu", "gpu", "ramBytes"]);
    assert.equal(view.json.hardware.gpu.vramBytes, 16 * GiB);
    assert.equal((await call("POST", "/api/local-models/remove", { headers, body: { what: "disk" } })).status, 400);
    assert.equal((await call("POST", "/api/local-models/remove", { headers, body: { what: "engine" } })).status, 200);
    assert.deepEqual(calls.at(-1), { remove: "engine" });
  } finally { server.close(); rmSync(root, { recursive: true, force: true }); }

  const ru = JSON.parse(readFileSync(new URL("../locales/ru/models.json", import.meta.url), "utf8"));
  const en = JSON.parse(readFileSync(new URL("../locales/en/models.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(ru).sort(), Object.keys(en).sort());
  const src = readFileSync(new URL("../console-core/model-install.mjs", import.meta.url), "utf8");
  const codes = new Set([...src.matchAll(/new InstallError\("([a-z_]+)"/g)].map((m) => m[1]));
  for (const reason of ["intel_mac", "unsupported_platform", "musl", "glibc_too_old"]) codes.add(reason); // причины pickBackend
  for (const code of codes) assert.ok(`models.install.error.${code}` in ru, code);
  for (const step of ["engine", "model", "check", "config", "done", "failed", "cancelled"]) assert.ok(`models.install.step.${step}` in ru, step);
});
