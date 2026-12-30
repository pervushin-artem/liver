// Распознавание голоса, которое ставит панель (console-core/voice-runtime.mjs): скачивание с
// докачкой и sha256, распаковка на место, проба, отметка последней, откат и очистка
// недоделанного, место по paths.runtimeDir. Сеть — подставная, архив собирается в тесте.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { cleanPartial, download, ensureVoice, ensureVoiceGpu, installVoice, MARKER, OFF_MARKER, prepareSeed, removeVoice, seedTargets, voiceNotices, voiceStatus, voiceTarget } from "../console-core/voice-runtime.mjs";
import { CUDA_CHOICE, GPU_FAILED, GPU_MARKER, LAST_RUN, gpuFailure, gpuStatus, markGpuFailed, setCudaWanted } from "../console-core/voice-gpu.mjs";
import { runtimeDir } from "../console-core/paths.mjs";
import { cleanEnv, cleanPanelOptions } from "./helpers/clean-machine.mjs";

const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const tarBin = process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";

function fakeNet(files) {
  const calls = [];
  const fetchImpl = async (url, { headers = {} } = {}) => {
    calls.push({ url, range: headers.Range ?? "" });
    const body = files[url];
    if (!body) return new Response("no", { status: 404 });
    const m = /^bytes=(\d+)-$/.exec(headers.Range ?? "");
    const from = m ? Number(m[1]) : 0;
    const slice = body.subarray(from);
    return new Response(slice, { status: m ? 206 : 200, headers: { "content-length": String(slice.length) } });
  };
  return { fetchImpl, calls };
}

function world() {
  const root = mkdtempSync(join(tmpdir(), "ac-voice-"));
  const target = voiceTarget();
  const exe = process.platform === "win32" ? ".exe" : "";
  const src = join(root, "src", "whisper-1.9.6");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, `whisper-cli${exe}`), "fake engine");
  writeFileSync(join(src, "LICENSE-whisper.cpp.txt"), "MIT");
  const archive = join(root, "engine.tar.gz");
  execFileSync(tarBin, ["-czf", archive, "-C", join(root, "src"), "whisper-1.9.6"], { windowsHide: true });
  const engine = readFileSync(archive);
  const model = Buffer.from("fake model ".repeat(1000));
  const parts = {
    version: "1.9.6",
    engine: { base: ["https://bad.example/", "https://good.example/"], targets: { [target]: ["whisper.tar.gz", sha(engine), engine.length] } },
    model: { name: "small", file: "ggml-small-q5_1.bin", sha256: sha(model), size: model.length, urls: ["https://hf.example/m.bin"] },
  };
  const net = fakeNet({ "https://good.example/whisper.tar.gz": engine, "https://hf.example/m.bin": model });
  const dir = join(root, "runtime", "voice");
  return { root, dir, parts, net, model, cleanup: () => removeTestDir(root) };
}

test("место: рядом с данными, при подставном AGENT_CONSOLE_HOME — рядом с ним; явная папка важнее", () => {
  assert.equal(runtimeDir("voice", { AGENT_CONSOLE_HOME: join("/x", "data", "panel") }), resolve("/x", "data", "runtime", "voice"));
  assert.equal(runtimeDir("voice", { AGENT_CONSOLE_VOICE_DIR: join("/y", "v"), AGENT_CONSOLE_HOME: "/x/panel" }), resolve("/y", "v"));
  assert.equal(runtimeDir("voice", { AGENT_CONSOLE_HOME: join("/u", ".agent-console") }), resolve("/u", ".agent-console", "runtime-parts", "voice"), "прежнее место — внутри него, не в профиле");
});

test("цель: процессор системы, а не Node (x64-Node на Windows ARM берёт arm64)", () => {
  assert.equal(voiceTarget("win32", "x64", "ARM64"), "win32-arm64");
  assert.equal(voiceTarget("linux", "arm64", "aarch64"), "linux-arm64");
  assert.equal(voiceTarget("darwin", "x64", "x86_64"), "darwin-x64");
});

test("установка: запасной адрес, sha, распаковка, проба, отметка последней; повторно модель не качается", async () => {
  const w = world();
  try {
    assert.equal(voiceStatus({ dir: w.dir }).state, "none");
    const steps = new Set();
    const probes = [];
    const status = await installVoice({ dir: w.dir, parts: w.parts, fetchImpl: w.net.fetchImpl, onProgress: (p) => steps.add(p.step), probe: async (x) => { probes.push(x); }, freeBytes: () => 1e12 });
    assert.equal(status.state, "installed");
    assert.equal(status.version, "1.9.6");
    assert.ok(existsSync(status.cliPath) && existsSync(status.modelPath));
    assert.deepEqual([...steps], ["engine", "model", "check"]);
    assert.equal(probes.length, 1);
    assert.ok(!existsSync(join(w.dir, "downloads", "whisper.tar.gz")), "архив после распаковки убран");
    const before = w.net.calls.filter((c) => c.url.includes("hf.example")).length;
    await installVoice({ dir: w.dir, parts: w.parts, fetchImpl: w.net.fetchImpl, probe: async () => {}, freeBytes: () => 1e12 });
    assert.equal(w.net.calls.filter((c) => c.url.includes("hf.example")).length, before, "цела — не качается снова");
    assert.equal(removeVoice({ dir: w.dir }).state, "none");
    assert.ok(!existsSync(join(w.dir, "models")));
  } finally { w.cleanup(); }
});

test("сбой: чужой sha, нет места, проба упала, нет сборки под систему — отметки нет, причина ключом", async () => {
  const w = world();
  try {
    const bad = structuredClone(w.parts);
    bad.model.sha256 = "0".repeat(64);
    await assert.rejects(installVoice({ dir: w.dir, parts: bad, fetchImpl: w.net.fetchImpl, probe: async () => {}, freeBytes: () => 1e12 }), (e) => e.key === "voice.error.download_failed" && /sha256/.test(e.params.error));
    assert.ok(!existsSync(join(w.dir, MARKER)));
    await assert.rejects(installVoice({ dir: w.dir, parts: w.parts, fetchImpl: w.net.fetchImpl, probe: async () => {}, freeBytes: () => 1000 }), (e) => e.key === "voice.error.no_space");
    await assert.rejects(installVoice({ dir: w.dir, parts: w.parts, fetchImpl: w.net.fetchImpl, probe: async () => { const e = new Error("x"); e.stderr = "error: illegal instruction"; throw e; }, freeBytes: () => 1e12 }),
      (e) => e.key === "voice.error.probe_failed" && /illegal instruction/.test(e.params.error));
    assert.ok(!existsSync(join(w.dir, "engine", `1.9.6-${voiceTarget()}`)), "сломанный движок убран");
    assert.ok(!existsSync(join(w.dir, MARKER)));
    await assert.rejects(installVoice({ dir: w.dir, parts: w.parts, target: "plan9-x64" }), (e) => e.key === "voice.error.unsupported");
  } finally { w.cleanup(); }
});

test("докачка с места обрыва; недоделанное стирается; повреждённая отметка — broken", async () => {
  const w = world();
  try {
    const dest = join(w.dir, "models", "m.bin");
    mkdirSync(join(w.dir, "models"), { recursive: true });
    writeFileSync(`${dest}.part`, w.model.subarray(0, 500));
    await download("https://hf.example/m.bin", dest, sha(w.model), { fetchImpl: w.net.fetchImpl });
    assert.equal(w.net.calls.at(-1).range, "bytes=500-");
    assert.deepEqual(readFileSync(dest), w.model);
    writeFileSync(join(w.dir, "models", "x.part"), "half");
    mkdirSync(join(w.dir, "engine", "half"), { recursive: true });
    const removed = cleanPartial({ dir: w.dir });
    assert.ok(removed.some((p) => p.endsWith("x.part")), "чужое недокачанное стёрто");
    assert.deepEqual(readdirSync(join(w.dir, "engine")), [], "папка движка без отметки стёрта");
    // Недокачанное нужного файла остаётся: повтор продолжит с места обрыва.
    writeFileSync(join(w.dir, "models", `${w.parts.model.file}.part`), "half");
    cleanPartial({ dir: w.dir, parts: w.parts });
    assert.ok(existsSync(join(w.dir, "models", `${w.parts.model.file}.part`)));
    writeFileSync(join(w.dir, MARKER), "{");
    assert.equal(voiceStatus({ dir: w.dir }).state, "broken");
    writeFileSync(join(w.dir, MARKER), JSON.stringify({ cli: "../../outside", model: "models/m.bin" }));
    assert.equal(voiceStatus({ dir: w.dir }).state, "broken", "путь из отметки — только внутри папки");
  } finally { w.cleanup(); }
});

test("веб-панель: состояние, установка в фоне с ходом, повтор во время установки — 409, удаление; таблица сборок цела", async () => {
  const { startServer } = await import("../web-panel/server.mjs");
  const { launchAuthorization } = await import("../web-panel/auth.mjs");
  const { readParts } = await import("../console-core/voice-runtime.mjs");
  const parts = readParts();
  assert.match(parts.model.sha256, /^[0-9a-f]{64}$/);
  // Модель — копия в служебном выпуске и Hugging Face закреплённого коммита: один недоступен — второй.
  assert.ok(parts.model.urls.length >= 2, "два адреса модели");
  assert.ok(parts.model.urls.every((u) => /^https:\/\/huggingface\.co\/ggerganov\/whisper\.cpp\/resolve\/[0-9a-f]{40}\//.test(u) || /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/runtime-whisper-[0-9.]+\//.test(u)), "модель — с закреплённого коммита или служебного выпуска");
  // Сборки — на все шесть целей, из служебного выпуска этого репозитория (не «последнего»).
  assert.deepEqual(Object.keys(parts.engine.targets).sort(), ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"]);
  assert.ok(parts.engine.base.length && parts.engine.base.every((b) => /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/runtime-whisper-[0-9.]+\/$/.test(b)), "адрес — служебный выпуск runtime-whisper-<версия>, не latest");
  for (const [target, entry] of Object.entries(parts.engine.targets)) {
    assert.match(target, /^(win32|darwin|linux)-(x64|arm64)$/);
    assert.match(entry[0], new RegExp(`^whisper-${parts.version.replace(/\./g, "\\.")}-${target}\\.(zip|tar\\.gz)$`), target);
    assert.match(entry[1], /^[0-9a-f]{64}$/, target);
    assert.ok(Number.isInteger(entry[2]) && entry[2] > 100_000, `${target}: размер`);
  }
  // Видеокарта: Metal — внутри сборки Apple Silicon; отдельные сборки — Vulkan и CUDA для x64
  // Windows и Linux, из того же выпуска, каждая закреплена sha256 и размером.
  assert.deepEqual(parts.gpu.builtin, { "darwin-arm64": "metal" });
  assert.ok(Number(parts.gpu.cuda.minCc) >= 5 && /^12\.\d+/.test(parts.gpu.cuda.version), "CUDA 12.x с порогом compute capability");
  for (const [target, builds] of Object.entries(parts.gpu.targets)) {
    assert.ok(["win32-x64", "linux-x64"].includes(target), `${target}: сборки для видеокарты — только x64 Windows и Linux`);
    assert.ok(parts.engine.targets[target], `${target}: без основной сборки видеокарта не ставится`);
    for (const [backend, entry] of Object.entries(builds)) {
      assert.ok(["vulkan", "cuda"].includes(backend), backend);
      assert.match(entry[0], new RegExp(`^whisper-${parts.version.replace(/\./g, "\\.")}-${target}-${backend}\\.(zip|tar\\.gz)$`), `${target} ${backend}`);
      assert.match(entry[1], /^[0-9a-f]{64}$/, `${target} ${backend}: sha256`);
      assert.ok(Number.isInteger(entry[2]) && entry[2] > 1_000_000, `${target} ${backend}: размер`);
    }
  }
  const root = mkdtempSync(join(tmpdir(), "ac-voice-srv-"));
  const env = cleanEnv(root);
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  let state = "none";
  let finish;
  let ensured = 0;
  const voice = {
    status: () => (state === "installed" ? { state, version: "1.9.6", modelName: "small-q5_1" } : { state }),
    install: ({ onProgress }) => new Promise((ok) => { onProgress({ step: "model", done: 50, total: 100 }); finish = () => { state = "installed"; ok(); }; }),
    remove: () => { state = "none"; },
    ensure: () => { ensured++; return Promise.reject(Object.assign(new Error("x"), { key: "voice.error.download_failed", params: { error: "offline" } })); },
    parts: () => ({ engine: { targets: { "linux-x64": ["a", "b"] } } }),
    target: () => "linux-x64",
    clean: () => {},
    device: () => ({ uses: "cpu", backend: "cpu", threads: 4, reason: "busy", cuda: { offer: true, on: false, bytes: 4e8 } }),
    cuda: (dir, on) => { cudaCalls.push(on); },
    gpu: ({ force }) => { gpuCalls.push(force); return Promise.resolve({ state: "installed", backend: "cuda" }); },
  };
  const cudaCalls = [];
  const gpuCalls = [];
  const secret = "voice-test-secret-1234567890";
  const { server, port, panel } = await startServer({ env, port: 0, secret, ...cleanPanelOptions(), voice });
  const call = (method, path, { body, headers = {} } = {}) => fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: { Host: `127.0.0.1:${port}`, ...(body ? { "Content-Type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, redirect: "manual",
  }).then(async (res) => ({ status: res.status, headers: res.headers, json: await res.json().catch(() => null) }));
  try {
    assert.equal((await call("GET", "/api/voice")).status, 401, "без входа — нет");
    const issued = await call("POST", "/api/launch-code", { headers: { Authorization: launchAuthorization(secret).header } });
    const url = new URL(issued.json.url);
    const res = await call("GET", url.pathname + url.search);
    const headers = { Cookie: res.headers.get("set-cookie").split(";")[0], "X-CSRF-Token": /#k=([A-Za-z0-9_-]+)$/.exec(res.headers.get("location"))[1], Origin: `http://127.0.0.1:${port}` };
    const first = await call("GET", "/api/voice", { headers });
    assert.deepEqual([first.json.state, first.json.available, first.json.target], ["none", true, "linux-x64"]);
    // Запуск панели сам ставит недостающее; не вышло — видно в карточке, повтор — сам.
    panel.startVoiceAuto();
    await new Promise((ok) => setTimeout(ok, 50));
    const auto = await call("GET", "/api/voice", { headers });
    assert.equal(ensured, 1);
    assert.deepEqual([auto.json.job.step, auto.json.job.auto], ["failed", true]);
    assert.match(auto.json.job.error, /offline/);
    const started = await call("POST", "/api/voice/install", { headers, body: {} });
    assert.equal(started.json.job.running, true);
    assert.deepEqual([started.json.job.step, started.json.job.done, started.json.job.total], ["model", 50, 100]);
    assert.equal((await call("POST", "/api/voice/install", { headers, body: {} })).status, 409);
    assert.equal((await call("POST", "/api/voice/remove", { headers, body: {} })).status, 409, "во время установки не удаляется");
    finish();
    await new Promise((ok) => setTimeout(ok, 50));
    const done = await call("GET", "/api/voice", { headers });
    assert.deepEqual([done.json.state, done.json.version, done.json.job.step], ["installed", "1.9.6", "done"]);
    assert.deepEqual(gpuCalls, [true], "«Поставить заново» решает о видеокарте заново");
    // Что распознаёт и почему — в ответе; CUDA — кнопкой: проверка входа, выбор, решение заново.
    assert.deepEqual([done.json.device.uses, done.json.device.reason], ["cpu", "busy"]);
    assert.equal((await call("POST", "/api/voice/cuda", { headers, body: { on: "yes" } })).status, 400);
    const cuda = await call("POST", "/api/voice/cuda", { headers, body: { on: true } });
    assert.equal(cuda.status, 200);
    await new Promise((ok) => setTimeout(ok, 50));
    assert.deepEqual([cudaCalls, gpuCalls], [[true], [true, true]]);
    assert.equal((await call("POST", "/api/voice/remove", { headers, body: {} })).json.state, "none");
  } finally { server.close(); removeTestDir(root); }
});

test("страница: карточка распознавания в настройках, все её тексты на обоих языках", () => {
  const app = readFileSync(new URL("../web-panel/public/app-settings.js", import.meta.url), "utf8");
  assert.match(app, /cards\.push\(await voiceCard\(\)\)/);
  const ru = JSON.parse(readFileSync(new URL("../locales/ru/voice.json", import.meta.url), "utf8"));
  const en = JSON.parse(readFileSync(new URL("../locales/en/voice.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(ru).sort(), Object.keys(en).sort());
  for (const key of app.match(/"voice\.[a-z_.]+"/g) ?? []) assert.ok(JSON.parse(key) in ru, key);
  for (const step of ["engine", "model", "check"]) assert.ok(`voice.step.${step}` in ru);
});

// Установка — это установлено всё (владелец, 27.12.2026): установщик везёт части (prepareSeed),
// первый запуск ставит их без сети, запуск чинит пропавшее, убранное владельцем само не возвращается.
const offline = async (url) => { throw new Error(`сеть не нужна: ${url}`); };

test("установщик: prepareSeed кладёт архив и модель; установка из них — без сети, файлы переносятся", async () => {
  const w = world();
  try {
    const seed = join(w.root, "app", "runtime", "voice-seed");
    const files = await prepareSeed({ into: seed, parts: w.parts, targets: [voiceTarget()], fetchImpl: w.net.fetchImpl });
    assert.equal(files.length, 2);
    assert.ok(files.every((f) => existsSync(f)));
    const status = await installVoice({ dir: w.dir, parts: w.parts, seed, fetchImpl: offline, probe: async () => {}, freeBytes: () => 1e12 });
    assert.equal(status.state, "installed");
    assert.ok(!existsSync(join(seed, w.parts.model.file)), "модель не лежит дважды");
    assert.equal(readFileSync(status.modelPath).length, w.model.length);
  } finally { w.cleanup(); }
});

test("установщик: испорченный файл в seed не берётся — качается из сети", async () => {
  const w = world();
  try {
    const seed = join(w.root, "seed");
    mkdirSync(seed, { recursive: true });
    writeFileSync(join(seed, w.parts.model.file), "подменённая модель");
    const status = await installVoice({ dir: w.dir, parts: w.parts, seed, fetchImpl: w.net.fetchImpl, probe: async () => {}, freeBytes: () => 1e12 });
    assert.equal(status.state, "installed");
    assert.ok(w.net.calls.some((c) => c.url === "https://hf.example/m.bin"), "модель — из сети");
    assert.equal(status.modelSha256, w.parts.model.sha256);
  } finally { w.cleanup(); }
});

test("запуск: ensureVoice ставит недостающее, стоящее не трогает, новую версию ставит, убранное — нет", async () => {
  const w = world();
  try {
    const opts = { dir: w.dir, fetchImpl: w.net.fetchImpl, probe: async () => {}, freeBytes: () => 1e12, seed: null };
    assert.ok((await ensureVoice({ ...opts, parts: w.parts })).installed, "не стояло — ставит");
    const calls = w.net.calls.length;
    assert.equal((await ensureVoice({ ...opts, parts: w.parts })).skipped, "current");
    assert.equal(w.net.calls.length, calls, "стоит — в сеть не ходит");
    // Новая версия в таблице (обновление) — ставится.
    const next = { ...w.parts, version: "1.9.7" };
    assert.equal((await ensureVoice({ ...opts, parts: next })).installed.version, "1.9.7");
    assert.equal(readdirSync(join(w.dir, "engine")).length, 2, "сразу прежняя не стирается: расшифровка могла взять её путь");
    cleanPartial({ dir: w.dir, parts: next });
    assert.deepEqual(readdirSync(join(w.dir, "engine")), [`1.9.7-${voiceTarget()}`], "при запуске прежняя версия движка убрана");
    assert.equal((await ensureVoice({ ...opts, parts: { ...next, format: 2 } })).skipped, "format", "таблица новее кода — не трогаем");
    // Испортилось (программа пропала) — чинится.
    rmSync(voiceStatus({ dir: w.dir }).cliPath);
    assert.equal(voiceStatus({ dir: w.dir }).state, "broken");
    assert.ok((await ensureVoice({ ...opts, parts: next })).installed);
    // Владелец убрал сам — само не возвращается; кнопка «Установить» возвращает и снимает отметку.
    removeVoice({ dir: w.dir });
    assert.equal(voiceStatus({ dir: w.dir }).removed, true);
    assert.equal((await ensureVoice({ ...opts, parts: next })).skipped, "removed");
    await installVoice({ ...opts, parts: next });
    assert.ok(!existsSync(join(w.dir, OFF_MARKER)));
    assert.equal((await ensureVoice({ ...opts, parts: next, target: "plan9-x64" })).skipped, "unsupported");
  } finally { w.cleanup(); }
});

test("установщик: на Windows — обе сборки (x64 и ARM), на остальных — своя; стоящее — части установщика убираются", async () => {
  assert.deepEqual(seedTargets("win32", "win32-x64"), ["win32-x64", "win32-arm64"]);
  assert.deepEqual(seedTargets("linux", "linux-arm64"), ["linux-arm64"]);
  const w = world();
  try {
    const opts = { dir: w.dir, parts: w.parts, fetchImpl: w.net.fetchImpl, probe: async () => {}, freeBytes: () => 1e12 };
    await installVoice({ ...opts, seed: null });
    const seed = join(w.root, "seed2");
    mkdirSync(seed, { recursive: true });
    writeFileSync(join(seed, w.parts.model.file), "переустановка поверх — лишние 190 МБ");
    assert.equal((await ensureVoice({ ...opts, seed })).skipped, "current");
    assert.ok(!existsSync(seed), "части установщика не лежат вторым экземпляром");
  } finally { w.cleanup(); }
});

// --- видеокарта ------------------------------------------------------------------------------
// Сборка для видеокарты (ensureVoiceGpu): железо, проба и сеть подставные, настоящей видеокарты
// и настоящего whisper-cli здесь нет.

function gpuWorld() {
  const w = world();
  const target = voiceTarget();
  const exe = process.platform === "win32" ? ".exe" : "";
  const src = join(w.root, "gsrc", "whisper-1.9.6-vk");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, `whisper-cli${exe}`), "fake gpu engine");
  const archive = join(w.root, "gpu.tar.gz");
  execFileSync(tarBin, ["-czf", archive, "-C", join(w.root, "gsrc"), "whisper-1.9.6-vk"], { windowsHide: true });
  const body = readFileSync(archive);
  w.parts.gpu = { cuda: { version: "12.8.1", minCc: 6.1 }, targets: { [target]: { vulkan: ["whisper-vk.tar.gz", sha(body), body.length] } } };
  w.gpuBody = body;
  w.net = fakeNet({ "https://good.example/whisper.tar.gz": readFileSync(join(w.root, "engine.tar.gz")), "https://good.example/whisper-vk.tar.gz": body, "https://good.example/whisper-cuda.tar.gz": body, "https://hf.example/m.bin": w.model });
  return w;
}
// Железо: встроенная Intel и отдельная AMD (Vulkan), как на настольной машине.
const HW = { platform: "linux", gpus: [
  { vendor: "intel", name: "Intel(R) UHD Graphics 770", integrated: true, vramBytes: 16e9 },
  { vendor: "amd", name: "AMD Radeon RX 7800 XT", integrated: false, vramBytes: 16e9 },
] };
// Журнал сборки Vulkan: встроенная — первой, как у ggml на таких машинах.
const LOG = "ggml_vulkan: Found 2 Vulkan devices:\nggml_vulkan: 0 = Intel(R) UHD Graphics 770 (Intel Corporation) | uma: 1 | fp16: 1\nggml_vulkan: 1 = AMD Radeon RX 7800 XT (AMD proprietary driver) | uma: 0 | fp16: 1\nwhisper_backend_init_gpu: using Vulkan0 backend\n";

test("видеокарта: ставится сборка Vulkan, проба выбирает отдельную видеокарту, уборка её не трогает; тот же ключ — железо не узнаётся", async () => {
  const w = gpuWorld();
  try {
    let detected = 0;
    const probes = [];
    const opts = { dir: w.dir, parts: w.parts, fetchImpl: w.net.fetchImpl, probe: async () => {}, freeBytes: () => 1e12, seed: null,
      gpu: { hardware: async () => { detected++; return HW; }, gpuProbe: async ({ args }) => { probes.push(args); return LOG; } } };
    const first = await ensureVoice(opts);
    assert.ok(first.installed);
    assert.deepEqual(first.gpu, { state: "installed", backend: "vulkan" });
    const gpu = gpuStatus(w.dir);
    assert.deepEqual([gpu.state, gpu.backend, gpu.device.index, gpu.device.name, gpu.device.vendor], ["installed", "vulkan", 1, "AMD Radeon RX 7800 XT", "amd"]);
    assert.deepEqual(probes, [[], ["-dev", "1"]], "встроенная стоит первой — вторая проба с выбором устройства");
    assert.equal(gpu.cliSha256, sha(Buffer.from("fake gpu engine")));
    // Уборка при запуске не стирает папку видеокарты; повторный запуск — ни железа, ни сети.
    cleanPartial({ dir: w.dir, parts: w.parts });
    assert.ok(existsSync(gpu.cliPath), "папка сборки для видеокарты в работе — не стирается");
    const calls = w.net.calls.length;
    assert.equal((await ensureVoice(opts)).gpu.state, "installed");
    assert.deepEqual([detected, w.net.calls.length], [1, calls], "тот же ключ — железо не узнаётся, в сеть не ходит");
    // Программу для видеокарты подменили — при запуске ставится заново.
    writeFileSync(gpu.cliPath, "подменённая программа");
    assert.equal((await ensureVoice(opts)).gpu.state, "installed");
    assert.deepEqual([detected, readFileSync(gpuStatus(w.dir).cliPath, "utf8")], [2, "fake gpu engine"]);
    // Лицензия whisper.cpp — в окне «Лицензии»; CUDA не стоит — её соглашения там нет.
    assert.deepEqual(voiceNotices({ dir: w.dir }).map((n) => n.name), ["whisper.cpp"]);
    // Удаление убирает и отметки видеокарты.
    markGpuFailed(w.dir, { backend: "vulkan", error: "x" });
    setCudaWanted(w.dir, true);
    removeVoice({ dir: w.dir });
    for (const mark of [GPU_MARKER, GPU_FAILED, LAST_RUN, CUDA_CHOICE]) assert.ok(!existsSync(join(w.dir, mark)), mark);
  } finally { w.cleanup(); }
});

test("видеокарта: не скачалось или подменено — ни запуск, ни обновление не держит, причина записана, запуск повторит", async () => {
  const w = gpuWorld();
  try {
    w.parts.gpu.targets[voiceTarget()].vulkan[1] = "0".repeat(64);
    const opts = { dir: w.dir, parts: w.parts, fetchImpl: w.net.fetchImpl, probe: async () => {}, freeBytes: () => 1e12, seed: null,
      gpu: { hardware: async () => HW, gpuProbe: async () => LOG } };
    const result = await ensureVoice(opts);
    assert.ok(result.installed, "основная сборка стоит — голос работает на процессоре");
    assert.deepEqual([result.gpu.state, result.gpu.reason], ["failed", "download_failed"]);
    assert.match(result.gpu.error, /sha256/);
    const mark = gpuStatus(w.dir);
    assert.deepEqual([mark.state, mark.reason, mark.key], ["none", "download_failed", null], "без ключа — следующий запуск попробует снова");
    // Обновление (update.mjs) видеокарту не ждёт вовсе: её решит запуск новой версии.
    const { defaultPrepareParts } = await import("../console-core/update.mjs");
    const git = async (args) => (String(args[1]).endsWith("voice-parts.json") ? JSON.stringify(w.parts) : Promise.reject(new Error("нет")));
    const calls = w.net.calls.length;
    const prepared = await defaultPrepareParts("v9", { git, ensure: (o) => ensureVoice({ ...opts, ...o, env: process.env }) });
    assert.deepEqual([prepared.skipped, prepared.gpu], ["current", { state: "skipped", reason: "later" }]);
    assert.equal(w.net.calls.length, calls, "обновление за сборкой для видеокарты в сеть не ходит");
  } finally { w.cleanup(); }
});

test("видеокарта: проба упала или видеокарты не видит — процессор, папка убрана; сбой при запуске перепроверяется", async () => {
  const w = gpuWorld();
  try {
    const opts = { dir: w.dir, parts: w.parts, fetchImpl: w.net.fetchImpl, probe: async () => {}, freeBytes: () => 1e12, seed: null };
    await installVoice(opts);
    const crash = await ensureVoiceGpu({ ...opts, hardware: async () => HW, gpuProbe: async () => { const e = new Error("exit 3"); e.stderr = "vk::createInstance: ErrorIncompatibleDriver"; throw e; } });
    assert.deepEqual([crash.state, crash.reason], ["none", "probe_failed"]);
    assert.match(crash.error, /IncompatibleDriver/);
    assert.deepEqual(readdirSync(join(w.dir, "engine")).filter((n) => n.includes("-vulkan")), [], "сломанная сборка убрана");
    const blind = await ensureVoiceGpu({ ...opts, force: true, hardware: async () => HW, gpuProbe: async () => "whisper_backend_init_gpu: no GPU found\n" });
    assert.deepEqual([blind.state, blind.reason], ["none", "no_device"]);
    // «Не увидела» решается заново через неделю (новый драйвер), а не навсегда; раньше — нет.
    let asked = 0;
    const later = (days) => () => new Date(Date.now() + days * 86400e3);
    await ensureVoiceGpu({ ...opts, now: later(1), hardware: async () => { asked++; return HW; }, gpuProbe: async () => LOG });
    assert.equal(asked, 0);
    assert.equal((await ensureVoiceGpu({ ...opts, now: later(8), hardware: async () => { asked++; return HW; }, gpuProbe: async () => LOG })).state, "installed");
    assert.equal(asked, 1);
    // Журнал без списка устройств и без «using … backend» — нет доказательства видеокарты: процессор.
    assert.equal((await ensureVoiceGpu({ ...opts, force: true, hardware: async () => HW, gpuProbe: async () => "whisper_init: loaded\n" })).reason, "no_device");
    // Встала, потом упала на голосовом: при запуске — проверка; не прошла — отметка остаётся, прошла — снята.
    await ensureVoiceGpu({ ...opts, force: true, hardware: async () => HW, gpuProbe: async () => LOG });
    markGpuFailed(w.dir, { backend: "vulkan", error: "device lost" });
    let probed = 0;
    const noHardware = async () => { throw new Error("железо не нужно"); };
    const again = await ensureVoiceGpu({ ...opts, hardware: noHardware, gpuProbe: async ({ args }) => { probed++; assert.deepEqual(args, ["-dev", "1"]); throw new Error("device lost"); } });
    assert.deepEqual([again.reason, probed, Boolean(gpuFailure(w.dir))], ["failed", 1, true]);
    const fixed = await ensureVoiceGpu({ ...opts, hardware: noHardware, gpuProbe: async () => LOG });
    assert.deepEqual([fixed.rechecked, gpuFailure(w.dir)], [true, null], "новый драйвер — видеокарта снова в работе");
  } finally { w.cleanup(); }
});

test("видеокарта: только встроенная или нет таблицы — процессор без опроса; CUDA — только по выбору владельца; установщик везёт Vulkan", async () => {
  const w = gpuWorld();
  try {
    const opts = { dir: w.dir, parts: w.parts, fetchImpl: w.net.fetchImpl, probe: async () => {}, freeBytes: () => 1e12, seed: null };
    await installVoice(opts);
    const igpu = await ensureVoiceGpu({ ...opts, hardware: async () => ({ platform: "linux", gpus: [HW.gpus[0]] }), gpuProbe: async () => assert.fail("пробы нет") });
    assert.deepEqual([igpu.state, igpu.reason], ["none", "no_gpu"], "только встроенная — процессор");
    const noTable = await ensureVoiceGpu({ ...opts, parts: { ...w.parts, gpu: undefined }, hardware: async () => assert.fail("железо не нужно") });
    assert.deepEqual([noTable.state, noTable.reason], ["none", "no_build"]);
    // NVIDIA: без выбора — Vulkan и предложение CUDA с размером; выбор — качается CUDA.
    const target = voiceTarget();
    w.parts.gpu.targets[target].cuda = ["whisper-cuda.tar.gz", "a".repeat(64), 4e8];
    const nvidia = { platform: "linux", gpus: [{ vendor: "nvidia", name: "NVIDIA GeForce RTX 5080", integrated: false, vramBytes: 16e9, driver: "590.10", computeCap: "12.0" }] };
    const vk = await ensureVoiceGpu({ ...opts, hardware: async () => nvidia, gpuProbe: async () => "  Device 0: NVIDIA GeForce RTX 5080, compute capability 12.0\n" });
    assert.deepEqual([vk.state, vk.backend, gpuStatus(w.dir).cudaOffer], ["installed", "vulkan", { bytes: 4e8 }]);
    setCudaWanted(w.dir, true);
    const asked = [];
    const cuda = await ensureVoiceGpu({ ...opts, fetchImpl: async (url) => { asked.push(url); return new Response("no", { status: 404 }); }, hardware: async () => nvidia, gpuProbe: async () => LOG });
    assert.deepEqual([cuda.state, cuda.reason], ["failed", "download_failed"]);
    assert.ok(asked.length && asked.every((u) => u.endsWith("whisper-cuda.tar.gz")), "выбор CUDA — качается CUDA");
    assert.equal(gpuStatus(w.dir).backend, "vulkan", "не встала CUDA — прежняя сборка Vulkan остаётся в работе");
    // CUDA скачалась, но пробу не прошла (старый драйвер) — ставится Vulkan, причина записана.
    w.parts.gpu.targets[target].cuda = ["whisper-cuda.tar.gz", sha(w.gpuBody), w.gpuBody.length];
    const nvLog = "ggml_vulkan: 0 = NVIDIA GeForce RTX 5080 (NVIDIA) | uma: 0 | fp16: 1\n";
    const probeOf = async ({ cli }) => { if (/-cuda-/.test(cli)) { const e = new Error("exit 1"); e.stderr = "CUDA driver version is insufficient"; throw e; } return nvLog; };
    const back = await ensureVoiceGpu({ ...opts, hardware: async () => nvidia, gpuProbe: probeOf });
    assert.deepEqual([back.state, back.backend, back.cudaFailed?.reason], ["installed", "vulkan", "probe_failed"]);
    assert.match(gpuStatus(w.dir).cudaFailed.error, /insufficient/);
    assert.deepEqual(readdirSync(join(w.dir, "engine")).filter((n) => n.includes("-cuda")), [], "непрошедшая CUDA убрана");
    // Установщик везёт и Vulkan своей цели (CUDA — нет).
    const seed = join(w.root, "seed");
    const files = await prepareSeed({ into: seed, parts: w.parts, targets: [target], fetchImpl: w.net.fetchImpl });
    assert.deepEqual(files.map((p) => p.split(/[\\/]/).pop()).sort(), ["ggml-small-q5_1.bin", "whisper-vk.tar.gz", "whisper.tar.gz"]);
  } finally { w.cleanup(); }
});
