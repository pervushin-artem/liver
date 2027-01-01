// Фоновый ход с моделями этой машины (web-panel/server-local-models.mjs runLocalJob): установка,
// уже скачанная модель и ускорение идут одной дорогой — одни поля, итог, отказ и отмена.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { readCatalog, recommend } from "../console-core/model-install.mjs";
import { createLocalModels } from "../web-panel/server-local-models.mjs";
import { cleanEnv } from "./helpers/clean-machine.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const HARDWARE = {
  platform: "linux", cpu: { arch: "x64", nodeArch: "x64", physicalCores: 8, logicalCores: 16 },
  memory: { totalBytes: 32 * 1024 ** 3, availableBytes: 20 * 1024 ** 3, limitBytes: null }, gpus: [], libc: { family: "glibc", version: "2.39" },
};

/** Маршруты моделей на подставной работе: w.work(job) — сама работа, detect — железо. */
async function withModels(run, { detect = async () => HARDWARE } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ac-local-jobs-"));
  const env = cleanEnv(root);
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  const catalog = readCatalog();
  const model = catalog.models.find((m) => m.role === "default").id;
  const found = { id: "0123456789abcdef", source: "ollama", name: "своя", path: join(root, "own.gguf") };
  const w = { model, work: async () => ({}) };
  const start = (job) => w.work(job);
  const { routes } = createLocalModels({ env, clock: () => 0, tr: (key) => `[${key}]`, platform: "linux", loadOrEmpty: () => ({ agents: [] }) }, { localModels: {
    catalog: () => catalog, recommend, detect, external: async () => [found],
    status: () => ({ engines: [], models: [], config: null }), server: () => ({}), needs: () => null, acceleration: () => null,
    install: start, useExternal: start, accelerate: start,
  } });
  w.call = async (method, path, body) => routes.find(([m, re]) => m === method && re.test(path))[2](body);
  w.start = (path) => w.call("POST", `/api/local-models/${path}`, w.kinds.find(([name]) => name === path)[1]);
  const job = async () => (await w.call("GET", "/api/local-models")).job;
  w.finished = async () => {
    for (let i = 0; i < 1000; i++) { const now = await job(); if (!now.running) return now; await new Promise((ok) => setImmediate(ok)); }
    return assert.fail("ход не кончился");
  };
  // Три вида хода: маршрут, тело запроса, свои поля в job.
  w.kinds = [
    ["install", { model }, { model }],
    ["use", { id: found.id }, { kind: "external", model: null, name: "своя", source: "ollama" }],
    ["acceleration", { enabled: true }, { kind: "acceleration", model: null }],
  ];
  try { await run(w); } finally { removeTestDir(root); }
}

test("установка, уже скачанная модель и ускорение: свои поля в job, итог, отказ (и брошенный сразу), отмена", () => withModels(async (w) => {
  const ended = { running: false, speed: 0, eta: null };
  for (const [path, , base] of w.kinds) {
    let finish;
    w.work = ({ hardware, onProgress }) => { assert.equal(hardware, HARDWARE); onProgress({ step: "verify", done: 3, total: 9 }); return new Promise((ok) => { finish = ok; }); };
    const started = (await w.start(path)).job;
    assert.deepEqual({ kind: undefined, ...started }, { kind: undefined, ...ended, ...base, running: true, step: "verify", done: 3, total: 9, error: null, result: null }, path);
    finish({ ready: true });
    assert.deepEqual(await w.finished(), { ...ended, ...base, step: "done", done: 1, total: 1, error: null, result: { ready: true } }, path);

    w.work = () => { throw Object.assign(new Error("диск"), { code: "ENOSPC" }); };
    await w.start(path);
    assert.deepEqual(await w.finished(), { ...ended, ...base, step: "failed", done: 0, total: 0, error: "диск", errorCode: "ENOSPC", result: null }, path);

    w.work = ({ signal }) => new Promise((_, no) => { signal.addEventListener("abort", () => no(Object.assign(new Error("отмена"), { code: "cancelled" }))); });
    assert.equal((await w.start(path)).job.running, true);
    await w.call("POST", "/api/local-models/cancel");
    assert.equal((await w.finished()).step, "cancelled", path);
  }
  // Ускорение снято при переустановке — причина словами панели.
  w.work = async () => ({ accelerationDropped: { key: "why", params: {} } });
  await w.start("install");
  assert.deepEqual((await w.finished()).result, { accelerationDropped: { key: "why", params: {}, text: "[why]" } });
}));

test("один ход за раз: пока идёт любой из трёх видов, остальные и он сам — 409", () => withModels(async (w) => {
  for (const [running] of w.kinds) {
    let finish;
    w.work = () => new Promise((ok) => { finish = ok; });
    await w.start(running);
    for (const [asked] of w.kinds) await assert.rejects(w.start(asked), (error) => error.status === 409, `идёт ${running}, просят ${asked}`);
    finish({});
    assert.equal((await w.finished()).step, "done");
  }
}));

test("отмена, пока узнаётся железо: работа не начинается, ход кончается отменой, следующий возможен", async () => {
  for (const kind of ["install", "use", "acceleration"]) {
    let known;
    const hardware = new Promise((ok) => { known = () => ok(HARDWARE); });
    let asked;
    const asking = new Promise((ok) => { asked = ok; });
    await withModels(async (w) => {
      let began = 0;
      w.work = async () => { began++; return {}; };
      const started = w.start(kind);
      await asking;
      await w.call("POST", "/api/local-models/cancel");
      known();
      await started;
      const end = await w.finished();
      assert.deepEqual([end.step, end.errorCode, end.error, began], ["cancelled", "cancelled", "[models.install.error.cancelled]", 0], kind);
      await w.start(kind);
      assert.deepEqual([(await w.finished()).step, began], ["done", 1], kind);
    }, { detect: () => { asked(); return hardware; } });
  }
});
