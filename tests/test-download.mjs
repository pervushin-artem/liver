// Скачивание (console-core/download.mjs) и его путь в сеть (console-core/system-fetch.mjs): прокси, место на
// диске, занятый файл, замолчавшее соединение, срок и отмена. Докачка, 5xx и sha — tests/test-model-install.mjs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inspect } from "node:util";

import { removeTestDir } from "./helpers/cleanup.mjs";
import { DownloadError, download, isNetworkFault } from "../console-core/download.mjs";
import { retryBusy } from "../console-core/fsutil.mjs";
import { downloadProxyEnv } from "../console-core/platform/git-proxy.mjs";
import { systemFetch } from "../console-core/system-fetch.mjs";

const sha = (data) => createHash("sha256").update(data).digest("hex");
const URL_ = "https://example.test/file.bin";
const body = Buffer.from("0123456789".repeat(100));
const whole = async () => new Response(body, { headers: { "content-length": String(body.length) } });
const silent = () => new Promise(() => {});

async function inDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "liver-download-"));
  try { await fn(dir, join(dir, "file.bin")); } finally { removeTestDir(dir); }
}
const failure = (promise) => promise.then(() => assert.fail("должен быть отказ"), (error) => error);

test("места не хватает — отказ до скачивания, с запасом на установку; причина не «сеть»", () => inDir(async (dir, file) => {
  const error = await failure(download(URL_, file, sha(body), { fetchImpl: whole, spare: (size) => size * 4, freeBytes: () => 4_999, retries: 3 }));
  assert.ok(error instanceof DownloadError);
  assert.deepEqual([error.reason, error.need, error.free, isNetworkFault(error), error.passing], ["no_space", 5_000, 4_999, false, false]);
  assert.ok(!existsSync(`${file}.part`));
  await download(URL_, file, sha(body), { fetchImpl: whole, spare: (size) => size * 4, freeBytes: () => 5_000 });
  assert.deepEqual(readFileSync(file), body);
}));

test("место кончилось на ходу — исключение, а не падение процесса; недокачанное место не держит", { skip: process.platform === "linux" ? false : "полный диск без прав есть только в Linux (/dev/full)" }, () => inDir(async (dir, file) => {
  symlinkSync("/dev/full", `${file}.part`);
  const error = await failure(download(URL_, file, sha(body), { fetchImpl: whole, freeBytes: () => null, retries: 3 }));
  assert.equal(error.reason, "no_space");
  assert.throws(() => lstatSync(`${file}.part`), { code: "ENOENT" });
}));

test("файл не записать — «диск», а не «сеть»; занятый ждём", () => inDir(async (dir, file) => {
  mkdirSync(`${file}.part`);
  const error = await failure(download(URL_, file, sha(body), { fetchImpl: whole }));
  assert.deepEqual([error.reason, isNetworkFault(error)], ["disk", false]);
  const below = join(dir, "plain");
  writeFileSync(below, "x");
  assert.equal((await failure(download(URL_, join(below, "file.bin"), sha(body), { fetchImpl: whole }))).reason, "disk", "папку не создать");
  let asked = 0;
  assert.equal(await retryBusy(() => { if (++asked < 3) throw Object.assign(new Error("x"), { code: "EBUSY" }); return "ok"; }, { stepMs: 1 }), "ok");
  await assert.rejects(retryBusy(() => { asked += 1; throw Object.assign(new Error("x"), { code: "ENOENT" }); }, { stepMs: 1 }));
  assert.equal(asked, 4, "не «занято» — не повторяется");
}));

test("соединение замолчало — обрывается и докачивается; до ответа и посреди файла", () => inDir(async (dir, file) => {
  const first = new ReadableStream({ start(c) { c.enqueue(body.subarray(0, 300)); } }); // дальше — тишина
  const asked = [];
  const answers = [silent, async () => new Response(first, { headers: { "content-length": String(body.length) } }),
    async () => new Response(body.subarray(300), { status: 206, headers: { "content-length": "700", "content-range": "bytes 300-999/1000" } })];
  const fetchImpl = (_url, { headers, signal }) => { asked.push([headers.Range ?? "", signal]); return answers.shift()(); };
  await download(URL_, file, sha(body), { fetchImpl, stallMs: 100, retries: 2, retryDelayMs: 1 });
  assert.deepEqual(readFileSync(file), body);
  assert.deepEqual(asked.map(([range]) => range), ["", "", "bytes=300-"]);
  assert.ok(asked.every(([, signal]) => signal.aborted), "каждая попытка закрыла своё соединение");
  const error = await failure(download(URL_, join(dir, "b"), sha(body), { fetchImpl: silent, stallMs: 20 }));
  assert.ok(isNetworkFault(error));
}));

test("общий срок — «не успело», отмена — отмена; недокачанное остаётся", () => inDir(async (dir, file) => {
  const late = await failure(download(URL_, file, sha(body), { fetchImpl: silent, signal: AbortSignal.timeout(30), retries: 5 }));
  assert.ok(isNetworkFault(late), String(late));
  const stop = new AbortController();
  const slow = async () => new Response(new ReadableStream({ start(c) { c.enqueue(body.subarray(0, 300)); } }), { headers: { "content-length": String(body.length) } });
  const error = await failure(download(URL_, file, sha(body), { fetchImpl: slow, signal: stop.signal, retries: 5, onProgress: () => stop.abort() }));
  assert.equal(error.code, "ABORTED");
  assert.equal(readFileSync(`${file}.part`).length, 300);
}));

test("сумма неизвестна (null) — файл отдаётся вызывающему на его проверку", () => inDir(async (dir, file) => {
  await download(URL_, file, null, { fetchImpl: whole });
  assert.deepEqual(readFileSync(file), body);
}));

test("прокси для скачивания — тот же, что у git: переменные, настройки git, система Windows", async () => {
  const git = (proxy) => async (args) => { assert.deepEqual(args, ["config", "--get-urlmatch", "http.proxy", URL_]); if (proxy === null) throw new Error("exit 1"); return proxy; };
  const system = async () => "http://system.test:8080";
  const of = (options) => downloadProxyEnv(URL_, { git: git(null), env: {}, platform: "win32", systemProxy: system, ...options });
  const both = (proxy) => ({ HTTP_PROXY: proxy, HTTPS_PROXY: proxy });
  assert.deepEqual(await of({}), both("http://system.test:8080"));
  assert.deepEqual(await of({ git: git("own.test:3128") }), both("http://own.test:3128"));
  assert.deepEqual(await of({ git: git("") }), {}, "пусто у git — «без прокси»");
  assert.deepEqual(await of({ env: { HTTPS_PROXY: "env.test:1" } }), both("http://env.test:1"), "адрес без схемы — http://");
  assert.deepEqual(await of({ git: git("http://own.test:1"), env: { HTTPS_PROXY: "http://env.test:1" } }), both("http://own.test:1"), "настройка git главнее переменных");
  assert.deepEqual(await of({ env: { http_proxy: "http://plain.test:1" } }), both("http://system.test:8080"), "http_proxy — не для адресов https");
  for (const broken of ["http://bad host:1", "http://", "socks5://socks.test:1080"]) assert.deepEqual(await of({ git: git(broken) }), {}, `${broken} — напрямую`);
  for (const except of ["*", "example.test", "other.test, .TEST", "example.test:443"]) {
    assert.deepEqual(await of({ git: git("http://own.test:1"), env: { NO_PROXY: except } }), {}, `NO_PROXY=${except} действует и на прокси из git`);
  }
  for (const other of ["ample.test", "example.test:80", "x.example.test"]) assert.deepEqual(await of({ env: { NO_PROXY: other } }), both("http://system.test:8080"), other);
  assert.deepEqual(await of({ env: { ALL_PROXY: "http://all.test:1" } }), both("http://all.test:1"));
  assert.deepEqual(await of({ systemProxy: async () => { throw new Error("x"); } }), {});
  for (const platform of ["linux", "darwin"]) {
    assert.deepEqual(await of({ platform }), {}, platform);
    assert.deepEqual(await of({ platform, git: git("http://own.test:1") }), both("http://own.test:1"), platform);
  }
});

/** Сервер на время fn: адрес и всё, что у него спросили. */
async function withServer({ request, connect }, fn) {
  const server = http.createServer(request);
  if (connect) server.on("connect", connect);
  await new Promise((up) => { server.listen(0, "127.0.0.1", up); });
  try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.closeAllConnections(); await new Promise((down) => { server.close(down); }); }
}

test("запрос идёт через прокси; отказ прокси — словами, как сбой сети", () => inDir(async (dir, file) => {
  const asked = [];
  await withServer({
    request: (req, res) => { asked.push(req.url); res.end(body); },
    connect: (req, socket) => { asked.push(`CONNECT ${req.url}`); socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n"); },
  }, async (proxy) => {
    const fetchImpl = (url, options) => systemFetch(url, { ...options, proxyOf: async () => ({ HTTP_PROXY: proxy, HTTPS_PROXY: proxy }) });
    await download("http://files.test/a.bin", file, sha(body), { fetchImpl });
    assert.deepEqual(readFileSync(file), body);
    const error = await failure(download("https://files.test/b.bin", join(dir, "b"), sha(body), { fetchImpl }));
    assert.ok(isNetworkFault(error));
    assert.match(error.message, /407/);
  });
  assert.deepEqual(asked, ["http://files.test/a.bin", "CONNECT files.test:443"]);
}));

test("логина и пароля прокси нет ни в тексте отказа, ни в его причинах", () => inDir(async (dir, file) => {
  const secret = "s3cret";
  const refused = async (proxyOf, words) => {
    const error = await failure(download("https://files.test/b.bin", file, sha(body), { fetchImpl: (url, options) => systemFetch(url, { ...options, proxyOf }) }));
    assert.ok(isNetworkFault(error));
    assert.match(error.message, words);
    for (const text of [error.message, inspect(error, { depth: 10, showHidden: true })]) assert.ok(!text.includes(secret) && !text.includes("person"), text);
  };
  await withServer({ connect: (req, socket) => { socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n"); } }, async (base) => {
    const proxy = base.replace("//", `//person:${secret}@`);
    await refused(async () => ({ HTTPS_PROXY: proxy }), /407/);
  });
  const broken = `http://person:${secret} x@bad host:1`;
  await refused(async () => ({ HTTPS_PROXY: broken }), /./);
  // Слова разных версий Node: полный адрес, адрес без схемы, причина внутри причины.
  for (const text of [`Invalid proxy URL: http://person:${secret}@proxy.test:1`, `tunnel via person:${secret}@proxy.test:1 failed`]) {
    await refused(async () => { throw new Error(text, { cause: new Error(text, { cause: Object.assign(new Error(text), { proxy: text }) }) }); }, /proxy\.test:1/);
  }
}));

test("ответы как у fetch: перенаправление, код, заголовки, докачка, обрыв", () => inDir(async (dir, file) => {
  const ranges = [];
  await withServer({ request: (req, res) => {
    if (req.url === "/start") { res.writeHead(302, { location: "/file" }); res.end("moved"); return; }
    if (req.url === "/loop") { res.writeHead(302, { location: "/loop" }); res.end(); return; }
    if (req.url !== "/file") { res.writeHead(404); res.end("no"); return; }
    ranges.push(req.headers.range ?? "");
    const from = Number(/\d+/.exec(req.headers.range ?? "0")[0]);
    res.writeHead(from ? 206 : 200, { "content-length": body.length - from, ...(from ? { "content-range": `bytes ${from}-999/1000` } : {}) });
    if (from) res.end(body.subarray(from));
    else res.write(body.subarray(0, 400), () => setTimeout(() => res.destroy(), 200)); // начатое успевает дойти
  } }, async (base) => {
    await download(`${base}/start`, file, sha(body), { retries: 2, retryDelayMs: 1 });
    assert.deepEqual(readFileSync(file), body);
    assert.deepEqual(ranges, ["", "bytes=400-"]);
    assert.equal((await failure(download(`${base}/none`, join(dir, "b"), sha(body)))).status, 404);
    await assert.rejects(systemFetch(`${base}/loop`), /too many redirects/);
  });
}));
