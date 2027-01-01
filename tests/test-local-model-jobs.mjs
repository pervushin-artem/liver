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

test("установка, уже скачанная модель и ускорение: свои поля в job, итог, отказ (и брошенный сразу), отмена", async () => {
  const root = mkdtempSync(join(tmpdir(), "ac-local-jobs-"));
  const env = cleanEnv(root);
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  const catalog = readCatalog();
  const model = catalog.models.find((m) => m.role === "default").id;
  const found = { id: "0123456789abcdef", source: "ollama", name: "своя", path: join(root, "own.gguf") };
  let work;
  const start = (job) => work(job);
  const { routes } = createLocalModels({ env, clock: () => 0, tr: (key) => `[${key}]`, platform: "linux", loadOrEmpty: () => ({ agents: [] }) }, { localModels: {
    catalog: () => catalog, recommend, detect: async () => HARDWARE, external: async () => [found],
    status: () => ({ engines: [], models: [], config: null }), server: () => ({}), needs: () => null, acceleration: () => null,
    install: start, useExternal: start, accelerate: start,
  } });
  const call = (method, path, body) => routes.find(([m, re]) => m === method && re.test(path))[2](body);
  const job = async () => (await call("GET", "/api/local-models")).job;
  const finished = async () => {
    for (let i = 0; i < 1000; i++) { const now = await job(); if (!now.running) return now; await new Promise((ok) => setImmediate(ok)); }
    return assert.fail("ход не кончился");
  };
  const ended = { running: false, speed: 0, eta: null };
  try {
    for (const [path, body, base] of [
      ["install", { model }, { model }],
      ["use", { id: found.id }, { kind: "external", model: null, name: "своя", source: "ollama" }],
      ["acceleration", { enabled: true }, { kind: "acceleration", model: null }],
    ]) {
      let finish;
      work = ({ hardware, onProgress }) => { assert.equal(hardware, HARDWARE); onProgress({ step: "verify", done: 3, total: 9 }); return new Promise((ok) => { finish = ok; }); };
      const started = (await call("POST", `/api/local-models/${path}`, body)).job;
      assert.deepEqual({ kind: undefined, ...started }, { kind: undefined, ...ended, ...base, running: true, step: "verify", done: 3, total: 9, error: null, result: null }, path);
      finish({ ready: true });
      assert.deepEqual(await finished(), { ...ended, ...base, step: "done", done: 1, total: 1, error: null, result: { ready: true } }, path);

      work = () => { throw Object.assign(new Error("диск"), { code: "ENOSPC" }); };
      await call("POST", `/api/local-models/${path}`, body);
      assert.deepEqual(await finished(), { ...ended, ...base, step: "failed", done: 0, total: 0, error: "диск", errorCode: "ENOSPC", result: null }, path);

      work = ({ signal }) => new Promise((_, no) => { signal.addEventListener("abort", () => no(Object.assign(new Error("отмена"), { code: "cancelled" }))); });
      assert.equal((await call("POST", `/api/local-models/${path}`, body)).job.running, true);
      await call("POST", "/api/local-models/cancel");
      assert.equal((await finished()).step, "cancelled", path);
    }
    // Ускорение снято при переустановке — причина словами панели.
    work = async () => ({ accelerationDropped: { key: "why", params: {} } });
    await call("POST", "/api/local-models/install", { model });
    assert.deepEqual((await finished()).result, { accelerationDropped: { key: "why", params: {}, text: "[why]" } });
  } finally { removeTestDir(root); }
});
