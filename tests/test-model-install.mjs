// Установка локальной модели в один клик (console-core/model-install.mjs, docs/АРХИТЕКТУРА.md,
// «Установка локальной модели»): каталог закреплён на тег и коммиты, совет по железу, скачивание
// с запасным адресом, перенаправлением, обрывом и докачкой по свежей ссылке, чужой sha, нехватка
// места, отмена, проба и откат Vulkan → CPU, отметка движка последней, настройка сервера моделей,
// удаление, «не спать», API веб-панели. Уже скачанные модели Ollama и LM Studio — tests/test-model-import.mjs.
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
import { CUDA_RUNTIMES, cudaVariant, TARGET_BACKENDS } from "../console-core/hardware.mjs";
import {
  accelerationView, diskNeed, disableModelServer, installAcceleration, installLocalModel, installNeeds, keepAwakeCommand, localModelsStatus, memoryNeed, readCatalog, recommend, removeLocalModel, writeServerConfig,
} from "../console-core/model-install.mjs";
import { checkModel, configFile, engineLibraryEnv, enginesRoot, modelsRoot, readConfig, readEngineMarker, TEMPLATES_DIR, verifyEngine } from "../console-core/model-server/index.mjs";
import { cleanEnv, cleanPanelOptions } from "./helpers/clean-machine.mjs";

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
//
// Обрыв — не по таймеру, а когда клиент ПРОЧИТАЛ все N байт (net.fetch считает прочитанное).
// Иначе обрыв гонится с чтением: fetch при ошибке тела выбрасывает принятые, но ещё не
// прочитанные куски, и под нагрузкой (CI Windows) .part получал 64 КБ из 100 000 — докачка
// честно шла с 65409, а тест ждал 100000.

async function fakeNet(files) {
  const calls = [];
  const signatures = new Set();
  const drop = {};
  const slow = {};
  const held = new Map(); // файл → {cut, destroy}: ответ отдал N байт и ждёт, пока клиент их прочтёт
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
        held.set(name, { cut, destroy: () => req.socket.destroy() });
        res.write(slice.subarray(0, cut));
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
  // fetch для установки: тело оборванного ответа отдаётся по запросу читателя (highWaterMark 0 —
  // ничего не копится впрок), и сокет рвётся только после того, как прочитаны все N байт.
  const cuttingFetch = async (url, init) => {
    const res = await fetch(url, init);
    const name = decodeURIComponent(new URL(res.url).pathname.split("/").pop());
    const hold = held.get(name);
    if (!hold || !res.body) return res;
    held.delete(name);
    const reader = res.body.getReader();
    let got = 0;
    const body = new ReadableStream({
      async pull(controller) {
        if (got >= hold.cut) hold.destroy();
        const { done, value } = await reader.read();
        if (done) controller.close(); else { got += value.length; controller.enqueue(value); }
      },
      cancel: (reason) => reader.cancel(reason),
    }, { highWaterMark: 0 });
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
  return { base, calls, drop, slow, fetch: cuttingFetch, close: () => { for (const s of sockets) s.destroy(); return new Promise((ok) => server.close(ok)); } };
}

/** Мир: временная папка, архивы движка (vulkan, cpu), две маленькие модели, каталог, сеть. */
async function world() {
  const root = mkdtempSync(join(tmpdir(), "ac-model-install-"));
  const env = { ...cleanEnv(root), AGENT_CONSOLE_HOME: join(root, "data", "panel") };
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  const archive = (backend) => {
    const src = join(root, `src-${backend}`, "llama-b13368");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "llama-server"), `fake ${backend} engine`);
    writeFileSync(join(src, "libggml.so.1.3.0"), `fake ${backend} lib`);
    writeFileSync(join(src, "LICENSE"), "MIT");
    if (process.platform !== "win32") symlinkSync("libggml.so.1.3.0", join(src, "libggml.so.1"));
    const file = join(root, `${backend}.tar.gz`);
    execFileSync(tarBin, ["-czf", file, "-C", join(root, `src-${backend}`), "llama-b13368"], { windowsHide: true });
    return readFileSync(file);
  };
  const vulkan = archive("vulkan");
  const cpu = archive("cpu");
  // CUDA — два архива, как у релиза: сборка (llama-b13368/) и cudart со своей верхней папкой.
  const cuda = archive("cuda");
  const rtSrc = join(root, "src-cudart", "cudart-llama-b13368-bin-ubuntu-cuda-13.5-x64");
  mkdirSync(rtSrc, { recursive: true });
  writeFileSync(join(rtSrc, "libcudart.so.13"), "fake cudart");
  writeFileSync(join(rtSrc, "libcublas.so.13"), "fake cublas");
  execFileSync(tarBin, ["-czf", join(root, "cudart.tar.gz"), "-C", join(root, "src-cudart"), "cudart-llama-b13368-bin-ubuntu-cuda-13.5-x64"], { windowsHide: true });
  const cudart = readFileSync(join(root, "cudart.tar.gz"));
  const big = Buffer.alloc(300_000);
  for (let i = 0; i < big.length; i++) big[i] = (i * 7) % 251;
  const small = Buffer.from("small model ".repeat(5000));
  const net = await fakeNet({ "vulkan.tar.gz": vulkan, "cpu.tar.gz": cpu, "cuda.tar.gz": cuda, "cudart.tar.gz": cudart, "big.gguf": big, "small.gguf": small });
  const catalog = {
    version: 1,
    engine: {
      name: "llama.cpp", build: "b13368", license: "MIT", base: [`${net.base}/gh-bad/`, `${net.base}/gh/`],
      targets: { "linux-x64": {
        vulkan: [["vulkan.tar.gz", sha(vulkan), vulkan.length]], cpu: [["cpu.tar.gz", sha(cpu), cpu.length]],
        "cuda-13": [["cuda.tar.gz", sha(cuda), cuda.length], ["cudart.tar.gz", sha(cudart), cudart.length, { strip: 1, into: "llama-b13368" }]],
      } },
    },
    models: [
      { id: "big", name: "Big", role: "default", file: "big.gguf", size: big.length, sha256: sha(big), template: "qwen35-panel", contextSize: 32768, kvBytesPerToken: 0, urls: [`${net.base}/hf/big.gguf`] },
      { id: "small", name: "Small", role: "use_anyway", file: "small.gguf", size: small.length, sha256: sha(small), template: "qwen35-panel", contextSize: 32768, kvBytesPerToken: 0, urls: [`${net.base}/hf/small.gguf`] },
    ],
  };
  const probes = [];
  const probe = async ({ server, dir, backend }) => {
    probes.push({ backend, markerAtProbe: existsSync(join(dir, "installed.json")), server });
    const devices = { vulkan: "Available devices:\n  Vulkan0: AMD Radeon RX 7800 XT (16368 MiB, 16000 MiB free)", cuda: "Available devices:\n  CUDA0: NVIDIA GeForce RTX (16303 MiB, 15022 MiB free)" }[backend];
    return { version: "version: 1.2.0-dev (build 13368, commit 7b923e60a)", devices: devices ?? "Available devices:" };
  };
  const awake = { started: 0, stopped: 0 };
  const serverCalls = [];
  const fakeServer = {
    alive: () => false, ensure: () => { serverCalls.push("ensure"); return "started"; }, reload: async () => { serverCalls.push("reload"); },
    stop: async () => { serverCalls.push("stop"); return true; }, status: () => ({}),
  };
  const opts = (extra = {}) => ({
    env, catalog, hardware: machine({ gpu: { vendor: "amd", name: "AMD Radeon RX 7800 XT", vramBytes: 16 * GiB } }), platform: process.platform,
    probe, freeBytes: () => 1e15, retryDelayMs: 10, server: fakeServer, fetchImpl: net.fetch,
    awake: () => { awake.started++; return () => { awake.stopped++; }; }, ...extra,
  });
  return {
    root, env, catalog, net, probes, probe, awake, serverCalls, fakeServer, opts, big, small,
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
    for (const [key, archives] of Object.entries(backends)) {
      const backend = key.split("-")[0]; // cuda-13, cuda-12 — сборки бэкенда cuda
      assert.ok(TARGET_BACKENDS[target].includes(backend), `${target} ${key}`);
      for (const [file, hash, size, options] of archives) {
        // Своя сборка — llama-<тег>-bin-…; у CUDA ещё runtime cudart того же релиза.
        assert.ok(file.startsWith(`llama-${engine.build}-bin-`) || (backend === "cuda" && file.startsWith("cudart-llama-")), file);
        assert.match(hash, /^[0-9a-f]{64}$/, file);
        assert.ok(Number.isInteger(size) && size > 1e6, file);
        if (options !== undefined) assert.deepEqual(Object.keys(options).sort(), ["into", "strip"], file);
      }
    }
  }
  // Vulkan на Windows и Linux, Metal, CPU; CUDA — необязательное ускорение на Windows x64 и Linux x64.
  for (const [target, need] of [["win32-x64", ["vulkan", "cpu", "cuda-13", "cuda-12"]], ["linux-x64", ["vulkan", "cpu", "cuda-13", "cuda-12"]], ["darwin-arm64", ["metal"]], ["win32-arm64", ["cpu"]], ["linux-arm64", ["cpu"]]]) {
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

test("каталог CUDA: каждой строке CUDA_RUNTIMES — сборка и cudart того же релиза и версии; на Linux cudart ложится к llama-server", () => {
  const { engine } = readCatalog();
  // Версии сборок b13368 (ассеты релиза): Windows — 13.5 и 12.4, Linux (ubuntu) — 13.5 и 12.8.
  const want = { "win32-x64": { 13: "13.5", 12: "12.4" }, "linux-x64": { 13: "13.5", 12: "12.8" } };
  for (const [target, versions] of Object.entries(want)) {
    for (const row of CUDA_RUNTIMES) {
      const archives = engine.targets[target][cudaVariant(row.cuda)];
      const v = versions[row.cuda];
      assert.equal(archives.length, 2, `${target} ${row.cuda}: сборка и cudart`);
      const [main, runtime] = archives;
      const os = target.startsWith("win32") ? "win" : "ubuntu";
      const ext = os === "win" ? "zip" : "tar.gz";
      assert.equal(main[0], `llama-${engine.build}-bin-${os}-cuda-${v}-x64.${ext}`);
      assert.equal(runtime[0], os === "win" ? `cudart-llama-bin-win-cuda-${v}-x64.zip` : `cudart-llama-${engine.build}-bin-ubuntu-cuda-${v}-x64.tar.gz`);
      for (const [file, , size] of archives) assert.ok(size > 1e8, `${file}: сборка CUDA — сотни МБ`);
      // В архиве Linux свой верхний каталог: cudart кладётся в llama-<тег>/ рядом с программой.
      if (os === "ubuntu") assert.deepEqual(runtime[3], { strip: 1, into: `llama-${engine.build}` });
      else assert.equal(main[3] ?? runtime[3], undefined, "zip Windows — плоский, всё в одну папку");
    }
  }
  for (const target of ["win32-arm64", "linux-arm64", "darwin-arm64"]) assert.ok(!Object.keys(engine.targets[target]).some((k) => k.startsWith("cuda")), target);
});

test("совет: ускорение CUDA — по драйверу и compute capability NVIDIA, размер обоих архивов; AMD и Mac — нет", () => {
  const catalog = readCatalog();
  const win = catalog.engine.targets["win32-x64"];
  const bytes = (list) => list.reduce((n, a) => n + a[2], 0);
  const at = (gpu, platform = "win32") => recommend(machine({ platform, gpu }), catalog).acceleration;
  assert.deepEqual(at(nvidia(16)), { backend: "cuda", cuda: "13", variant: "cuda-13", downloadBytes: bytes(win["cuda-13"]) });
  assert.deepEqual(at({ ...nvidia(16), driver: "566.36" }), { backend: "cuda", cuda: "12", variant: "cuda-12", downloadBytes: bytes(win["cuda-12"]) }, "драйвер старше 580 — линия 12");
  assert.deepEqual(at({ ...nvidia(16), computeCap: "6.1" }).cuda, "12", "Pascal: CUDA 13 его не поддерживает");
  assert.equal(at({ ...nvidia(16), driver: "531.18" }), null, "драйвер старше 550 — без ускорения");
  assert.equal(at({ vendor: "amd", name: "AMD Radeon RX 7800 XT", vramBytes: 16 * GiB }), null);
  assert.equal(at(nvidia(16), "linux").downloadBytes, bytes(catalog.engine.targets["linux-x64"]["cuda-13"]));
  assert.equal(recommend(machine({ platform: "darwin", arch: "arm64", gpu: { vendor: "apple", name: "Apple M3", vramBytes: null, unifiedMemory: true, integrated: true } }), catalog).acceleration, null);
  const glibc = recommend(machine({ platform: "linux", gpu: nvidia(16), libc: { family: "glibc", version: "2.35" } }), catalog);
  assert.deepEqual([glibc.recommended.backend, glibc.acceleration], ["vulkan", null], "glibc 2.35: Vulkan да, CUDA (нужна 2.39) — нет");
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

test("ускорение CUDA: оба архива проверены и распакованы к llama-server, проба CUDA до отметки, настройка с запасным Vulkan; повторная установка его не снимает; убрать — снова Vulkan, файлы стёрты", async () => {
  const w = await world();
  try {
    const hw = machine({ gpu: nvidia(16) }); // Linux, драйвер 617, cc 8.9 → CUDA 13
    assert.equal(accelerationView({ env: w.env, catalog: w.catalog, rec: recommend(hw, w.catalog) }), null, "модели нет — ускорять нечего");
    await assert.rejects(installAcceleration(w.opts({ hardware: hw })), (e) => e.code === "acceleration_needs_gpu");
    await installLocalModel(w.opts({ model: "big", enable: true, hardware: hw }));
    assert.equal(readConfig(w.env).engine, "b13368-vulkan", "сначала — Vulkan: CUDA сама не ставится");
    const rec = recommend(hw, w.catalog);
    const offer = accelerationView({ env: w.env, catalog: w.catalog, rec });
    const both = w.catalog.engine.targets["linux-x64"]["cuda-13"].reduce((n, a) => n + a[2], 0);
    assert.deepEqual([offer.state, offer.cuda, offer.downloadBytes, offer.diskBytes], ["none", "13", both, diskNeed(both * 2)]);

    const steps = new Set();
    w.serverCalls.length = 0;
    const result = await installAcceleration(w.opts({ hardware: hw, onProgress: (p) => steps.add(p.step) }));
    assert.deepEqual([result.backend, result.cuda, result.engine, result.fallbackEngine, result.server], ["cuda", "13", "b13368-cuda", "b13368-vulkan", "started"]);
    assert.deepEqual([...steps], ["acceleration", "check", "config"]);
    assert.ok(["/gh/cuda.tar.gz", "/gh/cudart.tar.gz"].every((p) => w.net.calls.some((c) => c.path === p)), "скачаны оба архива");
    assert.deepEqual(w.probes.at(-1).backend, "cuda");
    assert.equal(w.probes.at(-1).markerAtProbe, false, "проба — до отметки");
    const dir = join(enginesRoot(w.env), "b13368-cuda");
    const marker = readEngineMarker(dir);
    assert.deepEqual([marker.backend, marker.variant, marker.server, marker.probe.devices[0].id], ["cuda", "cuda-13", "llama-b13368/llama-server", "CUDA0"]);
    assert.ok(marker.files["llama-b13368/libcudart.so.13"] && marker.files["llama-b13368/libcublas.so.13"], "cudart — рядом с программой и под sha");
    assert.ok(!existsSync(join(dir, "cudart-llama-b13368-bin-ubuntu-cuda-13.5-x64")), "верхняя папка cudart срезана");
    await verifyEngine(dir);
    assert.ok(!existsSync(join(enginesRoot(w.env), "downloads", "cudart.tar.gz")), "архивы после распаковки убраны");
    const config = readConfig(w.env);
    assert.deepEqual([config.enabled, config.engine, config.fallbackEngine, config.model], [true, "b13368-cuda", "b13368-vulkan", "big.gguf"]);
    assert.deepEqual(w.serverCalls, ["ensure"]);
    assert.equal(accelerationView({ env: w.env, catalog: w.catalog, rec }).state, "active");

    // «Включить» и повторная установка той же модели — ускорение остаётся, ничего не качается.
    const before = w.net.calls.length;
    await installLocalModel(w.opts({ model: "big", enable: true, hardware: hw }));
    assert.deepEqual([readConfig(w.env).engine, readConfig(w.env).fallbackEngine, w.net.calls.length], ["b13368-cuda", "b13368-vulkan", before]);
    assert.equal((await installAcceleration(w.opts({ hardware: hw }))).reusedEngine, true);

    // Убрать: настройка — снова Vulkan, живой сервер перечитывает её ДО стирания файлов CUDA.
    const order = [];
    const live = { ...w.fakeServer, alive: () => true, reload: async () => { order.push(["reload", readConfig(w.env).engine, existsSync(dir)]); } };
    const status = await removeLocalModel({ env: w.env, catalog: w.catalog, what: "acceleration", server: live });
    assert.deepEqual(order, [["reload", "b13368-vulkan", true]]);
    assert.ok(!existsSync(dir), "папка CUDA стёрта");
    const after = readConfig(w.env);
    assert.deepEqual([after.enabled, after.engine, after.fallbackEngine], [true, "b13368-vulkan", null]);
    assert.ok(!("fallbackEngine" in JSON.parse(readFileSync(configFile(w.env), "utf8"))));
    assert.deepEqual(status.engines.map((e) => e.backend), ["vulkan"]);
    assert.equal(accelerationView({ env: w.env, catalog: w.catalog, rec }).state, "none", "снова предлагается");
    for (const p of [dir, configFile(w.env)]) assert.ok(inside(w.root, p), p);
  } finally { await w.cleanup(); }
});

test("ускорение CUDA: проба не видит CUDA — папка стёрта, модель на Vulkan; не NVIDIA или модель на процессоре — не предлагается; обрыв — папки нет, .part остаётся", async () => {
  const w = await world();
  try {
    const hw = machine({ gpu: nvidia(16) });
    await installLocalModel(w.opts({ model: "big", enable: true, hardware: hw }));
    const blind = async (x) => ({ ...(await w.probe(x)), ...(x.backend === "cuda" ? { devices: "Available devices:" } : {}) });
    await assert.rejects(installAcceleration(w.opts({ hardware: hw, probe: blind })), (e) => e.code === "no_device" && e.params.backend === "cuda");
    assert.ok(!existsSync(join(enginesRoot(w.env), "b13368-cuda")), "0,7 ГБ, которые не запустятся, не остаются");
    assert.deepEqual([readConfig(w.env).engine, readConfig(w.env).fallbackEngine], ["b13368-vulkan", null], "настройка не тронута");
    await assert.rejects(installAcceleration(w.opts({ hardware: hw, freeBytes: () => GiB })), (e) => e.code === "no_space");
    // Обрыв посреди cudart — не откат: недораспакованной папки (до гигабайта) нет, .part остаётся,
    // следующая попытка докачивает с места обрыва.
    w.net.drop["cudart.tar.gz"] = 100;
    await assert.rejects(installAcceleration(w.opts({ hardware: hw, retries: 0 })), (e) => e.code === "download_failed");
    assert.ok(!existsSync(join(enginesRoot(w.env), "b13368-cuda")), "половина сборки не остаётся");
    const part = join(enginesRoot(w.env), "downloads", "cudart.tar.gz.part");
    assert.ok(existsSync(part) && statSync(part).size === 100, ".part — для докачки");
    assert.equal(readConfig(w.env).engine, "b13368-vulkan");
    await installAcceleration(w.opts({ hardware: hw }));
    assert.equal(w.net.calls.filter((c) => c.path === "/gh/cudart.tar.gz").at(-1).range, "bytes=100-");
    assert.equal(readConfig(w.env).engine, "b13368-cuda");

    // AMD — нет ускорения; модель на процессоре (видеокарта мала) — тоже.
    await assert.rejects(installAcceleration(w.opts()), (e) => e.code === "no_acceleration" && e.key === "models.install.error.no_acceleration");
    const w2 = await world();
    try {
      const small = machine({ gpu: nvidia(1) }); // 1 ГБ видеопамяти: модель (+1 ГБ на прочее) — на процессоре
      await installLocalModel(w2.opts({ model: "big", hardware: small }));
      assert.equal(readConfig(w2.env).engine, "b13368-cpu");
      assert.equal(accelerationView({ env: w2.env, catalog: w2.catalog, rec: recommend(small, w2.catalog) }), null);
      await assert.rejects(installAcceleration(w2.opts({ hardware: small })), (e) => e.code === "acceleration_needs_gpu");
    } finally { await w2.cleanup(); }
  } finally { await w.cleanup(); }
});

/** Тот же каталог на другой сборке llama.cpp (обновление панели) и проба, называющая её. */
function bumped(w, build) {
  const catalog = JSON.parse(JSON.stringify(w.catalog));
  catalog.engine.build = build;
  const probe = async (x) => ({ ...(await w.probe(x)), version: `version: 1.2.0-dev (build ${build.slice(1)}, commit 0000000)` });
  return { catalog, probe };
}

test("ускорение CUDA после обновления llama.cpp: прежнее видно и убирается; переустановка ставит CUDA новой сборки, прежняя папка стёрта; не встала — снята с причиной", async () => {
  const w = await world();
  try {
    const hw = machine({ gpu: nvidia(16) });
    await installLocalModel(w.opts({ model: "big", enable: true, hardware: hw }));
    await installAcceleration(w.opts({ hardware: hw }));
    const root = enginesRoot(w.env);
    // Панель обновилась: в каталоге b13400, на диске и в настройке — b13368.
    const next = bumped(w, "b13400");
    const rec = recommend(hw, next.catalog);
    const view = accelerationView({ env: w.env, catalog: next.catalog, rec });
    assert.equal(view.state, "active", "ускорение прежней сборки видно (раньше — пропадало)");
    assert.ok(view.installedBytes > 0 && view.downloadBytes > 0, "размер прежней и сколько скачать под новую");
    // Переустановка на новой сборке: Vulkan b13400 и CUDA b13400, b13368-cuda стёрта.
    const steps = new Set();
    const result = await installLocalModel(w.opts({ model: "big", enable: true, hardware: hw, catalog: next.catalog, probe: next.probe, onProgress: (p) => steps.add(p.step) }));
    assert.ok(steps.has("acceleration"));
    assert.deepEqual([result.engine, result.acceleration, result.accelerationDropped], ["b13400-vulkan", "b13400-cuda", null]);
    assert.deepEqual([readConfig(w.env).engine, readConfig(w.env).fallbackEngine], ["b13400-cuda", "b13400-vulkan"]);
    assert.ok(!existsSync(join(root, "b13368-cuda")), "папка CUDA прежней сборки не остаётся сиротой");
    assert.equal(readEngineMarker(join(root, "b13400-cuda")).build, "b13400");
    // Убрать со «старым» каталогом (панель откатили): ускорение узнаётся по настройке.
    await removeLocalModel({ env: w.env, catalog: w.catalog, what: "acceleration", server: w.fakeServer });
    assert.deepEqual([readConfig(w.env).engine, readConfig(w.env).fallbackEngine], ["b13400-vulkan", null]);
    assert.ok(!existsSync(join(root, "b13400-cuda")));

    // Снова ускорение и новая сборка, но CUDA на ней не видит видеокарту — снята с причиной, модель на Vulkan.
    await installAcceleration(w.opts({ hardware: hw, catalog: next.catalog, probe: next.probe }));
    const third = bumped(w, "b13500");
    const blind = async (x) => ({ ...(await third.probe(x)), ...(x.backend === "cuda" ? { devices: "Available devices:" } : {}) });
    const dropped = await installLocalModel(w.opts({ model: "big", enable: true, hardware: hw, catalog: third.catalog, probe: blind }));
    assert.deepEqual([dropped.acceleration, dropped.accelerationDropped.code, dropped.accelerationDropped.key], [null, "no_device", "models.install.error.no_device"]);
    assert.deepEqual([readConfig(w.env).engine, readConfig(w.env).fallbackEngine], ["b13500-vulkan", null]);
    assert.deepEqual(readdirSync(root).filter((n) => n.endsWith("-cuda")), [], "ни новой, ни прежней CUDA");
  } finally { await w.cleanup(); }
});

test("ускорение CUDA: стоит сборка другой линии CUDA — место проверяется и размер скачивания виден; отмена — без половины папки", async () => {
  const w = await world();
  try {
    const hw = machine({ gpu: nvidia(16) });
    await installLocalModel(w.opts({ model: "big", enable: true, hardware: hw }));
    await installAcceleration(w.opts({ hardware: hw }));
    const dir = join(enginesRoot(w.env), "b13368-cuda");
    // Как будто стоит CUDA 12 (драйвер обновили — теперь подходит 13).
    const marker = JSON.parse(readFileSync(join(dir, "installed.json"), "utf8"));
    writeFileSync(join(dir, "installed.json"), JSON.stringify({ ...marker, variant: "cuda-12" }));
    const rec = recommend(hw, w.catalog);
    const view = accelerationView({ env: w.env, catalog: w.catalog, rec });
    assert.deepEqual([view.state, view.cuda, view.downloadBytes], ["active", "12", rec.acceleration.downloadBytes]);
    await assert.rejects(installAcceleration(w.opts({ hardware: hw, freeBytes: () => GiB })), (e) => e.code === "no_space", "место проверено (раньше пропускалось)");

    // Отмена посреди сборки CUDA: папки нет, .part остался, настройка — какой была.
    w.net.slow["cudart.tar.gz"] = true;
    const abort = new AbortController();
    const run = installAcceleration(w.opts({ hardware: hw, signal: abort.signal, onProgress: (p) => { if (p.file === "cudart.tar.gz" && p.done > 0) abort.abort(); } }));
    await assert.rejects(run, (e) => e.code === "cancelled");
    assert.ok(!existsSync(dir), "недораспакованная CUDA стёрта");
    assert.ok(existsSync(join(enginesRoot(w.env), "downloads", "cudart.tar.gz.part")));
    assert.ok(!existsSync(join(enginesRoot(w.env), "downloads", "cuda.tar.gz")), "целый архив без папки не лежит");
  } finally { await w.cleanup(); }
});

test("ускорение CUDA не подходит видеокарте NVIDIA — причина словами: драйвер, старая видеокарта, старая система", async () => {
  const w = await world();
  try {
    const old = machine({ gpu: { ...nvidia(16), driver: "545.10" } });
    await installLocalModel(w.opts({ model: "big", enable: true, hardware: old }));
    const rec = recommend(old, w.catalog);
    assert.deepEqual([rec.acceleration, rec.accelerationReason], [null, "driver_too_old"]);
    assert.deepEqual(accelerationView({ env: w.env, catalog: w.catalog, rec }), { cuda: null, state: "unavailable", downloadBytes: 0, diskBytes: 0, installedBytes: 0, reason: "driver_too_old" });
    const error = await installAcceleration(w.opts({ hardware: old })).catch((e) => e);
    assert.deepEqual([error.code, error.key], ["no_acceleration", "models.install.error.no_acceleration_driver_too_old"]);
    const glibc = machine({ gpu: nvidia(16), libc: { family: "glibc", version: "2.36" } });
    assert.equal((await installAcceleration(w.opts({ hardware: glibc })).catch((e) => e)).key, "models.install.error.no_acceleration_glibc_too_old");
    // Отметка установки несёт размер и время каждого файла: перезапуск сверяет без полного sha.
    const vulkan = join(enginesRoot(w.env), "b13368-vulkan");
    let hashes = 0;
    const checked = await verifyEngine(vulkan, { hash: async () => { hashes++; return ""; } });
    assert.deepEqual([checked.hashed, hashes], [false, 0]);
  } finally { await w.cleanup(); }
});

test("окружение движка: на Linux у CUDA папка программы первой в LD_LIBRARY_PATH, у остальных — как было", () => {
  const env = { PATH: "/usr/bin", LD_LIBRARY_PATH: "/opt/x" };
  assert.equal(engineLibraryEnv(env, { platform: "linux", backend: "cuda", serverPath: "/r/llama/b13368-cuda/llama-b13368/llama-server" }).LD_LIBRARY_PATH, "/r/llama/b13368-cuda/llama-b13368:/opt/x");
  assert.equal(engineLibraryEnv({}, { platform: "linux", backend: "cuda", serverPath: "/a/llama-server" }).LD_LIBRARY_PATH, "/a");
  assert.equal(engineLibraryEnv(env, { platform: "linux", backend: "vulkan", serverPath: "/a/llama-server" }), env);
  assert.equal(engineLibraryEnv(env, { platform: "win32", backend: "cuda", serverPath: "C:\\a\\llama-server.exe" }), env);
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
  const env = cleanEnv(root);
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
  const { server, port } = await startServer({ env, port: 0, secret, ...cleanPanelOptions(), localModels });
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
  // Коды ошибок — по всем частям установки (model-install.mjs и model-install-*.mjs).
  const src = ["", "-base", "-engine", "-cuda", "-external"].map((part) => readFileSync(new URL(`../console-core/model-install${part}.mjs`, import.meta.url), "utf8")).join("\n");
  const codes = new Set([...src.matchAll(/new InstallError\("([a-z_]+)"/g)].map((m) => m[1]));
  for (const reason of ["intel_mac", "unsupported_platform", "musl", "glibc_too_old"]) codes.add(reason); // причины pickBackend
  for (const code of codes) assert.ok(`models.install.error.${code}` in ru, code);
  for (const step of ["engine", "model", "check", "config", "done", "failed", "cancelled"]) assert.ok(`models.install.step.${step}` in ru, step);
});

test("веб-панель: ускорение CUDA — вид, включение в фоне с ходом и отменой, 409 во время хода, убрать — remove acceleration", async () => {
  const { startServer } = await import("../web-panel/server.mjs");
  const { launchAuthorization } = await import("../web-panel/auth.mjs");
  const root = mkdtempSync(join(tmpdir(), "ac-local-accel-"));
  const env = cleanEnv(root);
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  const calls = [];
  let release;
  const catalog = readCatalog();
  const hw = machine({ platform: "win32", gpu: nvidia(16) });
  const localModels = {
    catalog: () => catalog, recommend, detect: async () => hw, external: () => [],
    status: () => ({ engines: [], models: [], config: null }), server: () => ({ enabled: true, running: false }), needs: () => null,
    acceleration: ({ rec }) => ({ cuda: rec.acceleration.cuda, state: "none", downloadBytes: rec.acceleration.downloadBytes, diskBytes: 1, installedBytes: 0 }),
    install: async () => { throw new Error("не должна зваться"); },
    accelerate: (o) => new Promise((ok, fail) => {
      calls.push({ accelerate: true, hardware: o.hardware === hw });
      o.onProgress({ step: "acceleration", done: 10, total: 100, speed: 5, eta: 18 });
      o.signal.addEventListener("abort", () => { const e = new Error("x"); e.code = "cancelled"; e.key = "models.install.error.cancelled"; fail(e); });
      release = () => ok({ backend: "cuda" });
    }),
    remove: async (o) => { calls.push({ remove: o.what }); },
    disable: async () => {},
  };
  const secret = "local-models-accel-secret-12345";
  const { server, port } = await startServer({ env, port: 0, secret, ...cleanPanelOptions(), localModels });
  const call = (method, path, { body, headers = {} } = {}) => fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: { Host: `127.0.0.1:${port}`, ...(body ? { "Content-Type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, redirect: "manual",
  }).then(async (res) => ({ status: res.status, headers: res.headers, json: await res.json().catch(() => null) }));
  try {
    const issued = await call("POST", "/api/launch-code", { headers: { Authorization: launchAuthorization(secret).header } });
    const url = new URL(issued.json.url);
    const res = await call("GET", url.pathname + url.search);
    const headers = { Cookie: res.headers.get("set-cookie").split(";")[0], "X-CSRF-Token": /#k=([A-Za-z0-9_-]+)$/.exec(res.headers.get("location"))[1], Origin: `http://127.0.0.1:${port}` };
    assert.equal((await call("POST", "/api/local-models/acceleration", { headers: { Cookie: headers.Cookie, Origin: headers.Origin }, body: { enabled: true } })).status, 403, "без CSRF — нет");
    const view = await call("GET", "/api/local-models", { headers });
    assert.deepEqual([view.json.acceleration.cuda, view.json.acceleration.state, view.json.recommendation.acceleration.variant], ["13", "none", "cuda-13"]);
    const started = await call("POST", "/api/local-models/acceleration", { headers, body: { enabled: true } });
    assert.deepEqual([started.json.job.running, started.json.job.kind, started.json.job.step, started.json.job.done], [true, "acceleration", "acceleration", 10]);
    assert.deepEqual(calls, [{ accelerate: true, hardware: true }]);
    assert.equal((await call("POST", "/api/local-models/acceleration", { headers, body: { enabled: true } })).status, 409);
    assert.equal((await call("POST", "/api/local-models/acceleration", { headers, body: { enabled: false } })).status, 409, "во время хода не убирается");
    await call("POST", "/api/local-models/cancel", { headers, body: {} });
    await new Promise((ok) => setTimeout(ok, 50));
    const cancelled = (await call("GET", "/api/local-models", { headers })).json.job;
    assert.deepEqual([cancelled.running, cancelled.kind, cancelled.step], [false, "acceleration", "cancelled"]);
    await call("POST", "/api/local-models/acceleration", { headers, body: { enabled: true } });
    release();
    await new Promise((ok) => setTimeout(ok, 50));
    assert.equal((await call("GET", "/api/local-models", { headers })).json.job.step, "done");
    assert.equal((await call("POST", "/api/local-models/acceleration", { headers, body: { enabled: false } })).status, 200);
    assert.deepEqual(calls.at(-1), { remove: "acceleration" });
  } finally { server.close(); rmSync(root, { recursive: true, force: true }); }
});

test("веб-панель: замок одного хода — ставится до ожидания железа (второй запрос — 409) и держится, пока убирается ускорение", async () => {
  const { startServer } = await import("../web-panel/server.mjs");
  const { launchAuthorization } = await import("../web-panel/auth.mjs");
  const root = mkdtempSync(join(tmpdir(), "ac-local-lock-"));
  const env = cleanEnv(root);
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  const catalog = readCatalog();
  const hw = machine({ platform: "win32", gpu: nvidia(16) });
  const calls = [];
  let hardwareReady;
  const hardwareGate = new Promise((ok) => { hardwareReady = ok; });
  let removed;
  const localModels = {
    catalog: () => catalog, recommend, detect: async () => { await hardwareGate; return hw; }, external: () => [],
    status: () => ({ engines: [], models: [], config: null }), server: () => ({ enabled: true, running: false }), needs: () => null,
    acceleration: () => null,
    install: async () => { calls.push("install"); return { model: "x" }; },
    accelerate: async () => { calls.push("accelerate"); return { backend: "cuda" }; },
    remove: (o) => new Promise((ok) => { calls.push(`remove ${o.what}`); removed = ok; }),
    disable: async () => {},
  };
  const secret = "local-models-lock-secret-123456";
  const { server, port } = await startServer({ env, port: 0, secret, ...cleanPanelOptions(), localModels });
  const call = (method, path, { body, headers = {} } = {}) => fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: { Host: `127.0.0.1:${port}`, ...(body ? { "Content-Type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, redirect: "manual",
  }).then(async (res) => ({ status: res.status, headers: res.headers, json: await res.json().catch(() => null) }));
  try {
    const issued = await call("POST", "/api/launch-code", { headers: { Authorization: launchAuthorization(secret).header } });
    const url = new URL(issued.json.url);
    const res = await call("GET", url.pathname + url.search);
    const headers = { Cookie: res.headers.get("set-cookie").split(";")[0], "X-CSRF-Token": /#k=([A-Za-z0-9_-]+)$/.exec(res.headers.get("location"))[1], Origin: `http://127.0.0.1:${port}` };
    // Первый ждёт железо — второй и третий в это окно получают 409, а не второй ход.
    const first = call("POST", "/api/local-models/acceleration", { headers, body: { enabled: true } });
    await new Promise((ok) => setTimeout(ok, 100));
    const model = catalog.models.find((m) => m.role === "default").id;
    assert.equal((await call("POST", "/api/local-models/acceleration", { headers, body: { enabled: true } })).status, 409);
    assert.equal((await call("POST", "/api/local-models/install", { headers, body: { model } })).status, 409);
    hardwareReady();
    assert.equal((await first).status, 200);
    await new Promise((ok) => setTimeout(ok, 50));
    assert.deepEqual(calls, ["accelerate"]);
    // Убирается ускорение (сервер моделей перечитывает настройку, файлы стираются) — установка ждёт.
    const removing = call("POST", "/api/local-models/acceleration", { headers, body: { enabled: false } });
    await new Promise((ok) => setTimeout(ok, 100));
    assert.equal((await call("POST", "/api/local-models/install", { headers, body: { model } })).status, 409);
    assert.equal((await call("POST", "/api/local-models/acceleration", { headers, body: { enabled: true } })).status, 409);
    assert.equal((await call("POST", "/api/local-models/remove", { headers, body: { what: "engine" } })).status, 409);
    removed();
    assert.equal((await removing).status, 200);
    assert.equal((await call("POST", "/api/local-models/install", { headers, body: { model } })).status, 200, "после — замок снят");
    assert.deepEqual(calls, ["accelerate", "remove acceleration", "install"]);
  } finally { server.close(); rmSync(root, { recursive: true, force: true }); }
});
