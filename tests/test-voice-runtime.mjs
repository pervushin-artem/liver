// Распознавание голоса, которое ставит панель (console-core/voice-runtime.mjs): скачивание с
// докачкой и sha256, распаковка на место, проба, отметка последней, откат и очистка
// недоделанного, место по paths.runtimeDir. Сеть — подставная, архив собирается в тесте.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { cleanPartial, download, ensureVoice, installVoice, MARKER, OFF_MARKER, prepareSeed, removeVoice, seedTargets, voiceStatus, voiceTarget } from "../console-core/voice-runtime.mjs";
import { runtimeDir } from "../console-core/paths.mjs";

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
  return { root, dir, parts, net, model, cleanup: () => rmSync(root, { recursive: true, force: true }) };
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
  const root = mkdtempSync(join(tmpdir(), "ac-voice-srv-"));
  const env = { ...process.env, AGENT_CONSOLE_HOME: join(root, "panel"), USERPROFILE: root, HOME: root };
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
  };
  const secret = "voice-test-secret-1234567890";
  const { server, port, panel } = await startServer({ env, port: 0, secret, voice });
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
    assert.equal((await call("POST", "/api/voice/remove", { headers, body: {} })).json.state, "none");
  } finally { server.close(); rmSync(root, { recursive: true, force: true }); }
});

test("страница: карточка распознавания в настройках, все её тексты на обоих языках", () => {
  const app = readFileSync(new URL("../web-panel/public/app.js", import.meta.url), "utf8");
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
    assert.deepEqual(await ensureVoice({ ...opts, parts: w.parts }), { skipped: "current" });
    assert.equal(w.net.calls.length, calls, "стоит — в сеть не ходит");
    // Новая версия в таблице (обновление) — ставится.
    const next = { ...w.parts, version: "1.9.7" };
    assert.equal((await ensureVoice({ ...opts, parts: next })).installed.version, "1.9.7");
    assert.equal(readdirSync(join(w.dir, "engine")).length, 2, "сразу прежняя не стирается: расшифровка могла взять её путь");
    cleanPartial({ dir: w.dir, parts: next });
    assert.deepEqual(readdirSync(join(w.dir, "engine")), [`1.9.7-${voiceTarget()}`], "при запуске прежняя версия движка убрана");
    assert.deepEqual(await ensureVoice({ ...opts, parts: { ...next, format: 2 } }), { skipped: "format" }, "таблица новее кода — не трогаем");
    // Испортилось (программа пропала) — чинится.
    rmSync(voiceStatus({ dir: w.dir }).cliPath);
    assert.equal(voiceStatus({ dir: w.dir }).state, "broken");
    assert.ok((await ensureVoice({ ...opts, parts: next })).installed);
    // Владелец убрал сам — само не возвращается; кнопка «Установить» возвращает и снимает отметку.
    removeVoice({ dir: w.dir });
    assert.equal(voiceStatus({ dir: w.dir }).removed, true);
    assert.deepEqual(await ensureVoice({ ...opts, parts: next }), { skipped: "removed" });
    await installVoice({ ...opts, parts: next });
    assert.ok(!existsSync(join(w.dir, OFF_MARKER)));
    assert.deepEqual(await ensureVoice({ ...opts, parts: next, target: "plan9-x64" }), { skipped: "unsupported" });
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
    assert.deepEqual(await ensureVoice({ ...opts, seed }), { skipped: "current" });
    assert.ok(!existsSync(seed), "части установщика не лежат вторым экземпляром");
  } finally { w.cleanup(); }
});
