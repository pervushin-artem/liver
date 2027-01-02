// Веб-панель: настоящий http-сервер на 127.0.0.1 и временные каталоги.
// Проверяется то, ради чего панель устроена так, как устроена: без входа API
// закрыт, ссылка входа одноразовая, чужой Host и чужой Origin отвергаются,
// без CSRF-токена ничего не меняется, токен бота наружу не уходит никогда.

import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";

import { MAX_LOGIN_CODES } from "../web-panel/server-sessions.mjs";
import { handlerFailure } from "../web-panel/server-errors.mjs";
import { startServer } from "../web-panel/server.mjs";
import { timerGivesWork } from "../web-panel/server-timers.mjs";
import { widensAgent, widensProject } from "../web-panel/server-agents.mjs";
import { cleanPanelOptions, profileEnv } from "./helpers/clean-machine.mjs";
import { launchAuthorization } from "../web-panel/auth.mjs";
import { sign } from "../console-core/signature.mjs";
import { watchCode } from "../web-panel/build-stamp.mjs";
import { openPanel } from "../web-panel/open-panel.mjs";
import { accessStatus, beginEnrollment, changeAccessApproved, confirmEnrollment, readReach, setReach, writeApproval } from "../console-core/guard.mjs";
import { createAgent } from "../console-core/provision.mjs";
import { CLAUDE_LEGACY_MODELS } from "../console-core/claude-models.mjs";
import { CLAUDE_MODELS, DEFAULT_CLAUDE_MODEL } from "../console-core/config.mjs";
import { markSupervisorStarting, startingPath } from "../console-core/agent-status.mjs";
import { base32Decode, totp } from "../console-core/totp.mjs";
import { currentVersion, formatVersion } from "../console-core/update.mjs";
import { conptyUnicode } from "../console-core/console-width.mjs";
import { appScripts, pageScriptTags } from "./helpers/page-scripts.mjs";
import { serverFile, serverSource } from "./helpers/server-source.mjs";

const TOKEN = "987654321:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const SECRET = "test-secret-value-1234567890";

function call(port, method, path, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      host: "127.0.0.1", port, method, path,
      headers: { Host: `127.0.0.1:${port}`, ...(payload ? { "Content-Type": "application/json" } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* не JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// Часы панели поддельные: коды 2FA, блокировка и срок режима изменения доступа
// проверяются без ожидания. otp.code() — код следующего шага и сдвиг часов к нему.
async function withPanel(fn, { enrolled = false, ...panelOptions } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ac-web-"));
  const env = {
    AGENT_CONSOLE_HOME: join(root, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(root, "channels"),
    AGENT_CONSOLE_CODEX_CHANNELS: join(root, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(root, "secretary"), ...profileEnv(root),
  };
  let now = 1_900_000_000_000;
  let otp = null;
  if (enrolled) {
    const { secret } = beginEnrollment(env, { now });
    const key = base32Decode(secret);
    confirmEnrollment(env, totp(key, now / 1000), now);
    otp = {
      code() { now += 30_000; return totp(key, now / 1000); },
      advance(ms) { now += ms; },
    };
  }
  const { server, port } = await startServer({ env, port: 0, secret: SECRET, clock: () => now, stopMarkDir: join(root, "stop-marks"), ...cleanPanelOptions(), ...panelOptions });
  const clock = { advance(ms) { now += ms; } };
  try { await fn({ port, root, env, otp, clock }); } finally { server.close(); removeTestDir(root); }
}

async function login(port) {
  const issued = await call(port, "POST", "/api/launch-code", { headers: { Authorization: launchAuthorization(SECRET).header } });
  assert.equal(issued.status, 200);
  const path = new URL(issued.json.url).pathname + new URL(issued.json.url).search;
  const res = await call(port, "GET", path);
  assert.equal(res.status, 303);
  const cookie = res.headers["set-cookie"][0].split(";")[0];
  assert.match(res.headers["set-cookie"][0], /HttpOnly/);
  assert.match(res.headers["set-cookie"][0], /SameSite=Strict/);
  const csrf = /^\/#k=([A-Za-z0-9_-]+)$/.exec(res.headers.location)?.[1];
  assert.ok(csrf, "токен страницы приходит во фрагменте адреса");
  const origin = `http://127.0.0.1:${port}`;
  return {
    cookie, csrf, path,
    get: (p) => call(port, "GET", p, { headers: { Cookie: cookie, "X-CSRF-Token": csrf } }),
    send: (method, p, body) => call(port, method, p, { body, headers: { Cookie: cookie, Origin: origin, "X-CSRF-Token": csrf } }),
  };
}

test("без входа: API закрыт, страница — подсказка о входе", async () => {
  await withPanel(async ({ port }) => {
    assert.equal((await call(port, "GET", "/api/state")).status, 401);
    assert.equal((await call(port, "GET", "/")).status, 401);
    assert.equal((await call(port, "POST", "/api/launch-code")).status, 401, "без секрета ссылку не выдают");
    assert.equal((await call(port, "POST", "/api/launch-code", { headers: { Authorization: `Bearer ${SECRET}` } })).status, 401, "секрет открытым текстом больше не принимается");
    assert.equal((await call(port, "POST", "/api/launch-code", { headers: { Authorization: launchAuthorization("wrong-secret").header } })).status, 401);
    const stale = launchAuthorization(SECRET, Date.now() - 120_000).header;
    assert.equal((await call(port, "POST", "/api/launch-code", { headers: { Authorization: stale } })).status, 401, "старая подпись");
  });
});

test("POST /login: открытая страница получает новую сессию по той же одноразовой ссылке", async () => {
  await withPanel(async ({ port }) => {
    const code = async () => {
      const issued = await call(port, "POST", "/api/launch-code", { headers: { Authorization: launchAuthorization(SECRET).header } });
      return new URL(issued.json.url).searchParams.get("code");
    };
    const Origin = `http://127.0.0.1:${port}`;
    const renew = (body, headers = { Origin }) => call(port, "POST", "/login", { body, headers });
    const fresh = await code();
    for (const headers of [{}, { Origin: "http://127.0.0.1:1" }]) {
      const foreign = await renew({ code: fresh }, headers);
      assert.equal(foreign.status, 403, "не со своей страницы");
      assert.equal(foreign.headers["set-cookie"], undefined);
    }
    const entered = await renew({ code: fresh });
    assert.equal(entered.status, 200);
    assert.match(entered.headers["set-cookie"][0], /^ac_session=[\w-]+; HttpOnly; SameSite=Strict; Path=\//);
    const headers = { Cookie: entered.headers["set-cookie"][0].split(";")[0], "X-CSRF-Token": entered.json.csrf };
    assert.equal((await call(port, "GET", "/api/state", { headers })).status, 200);
    for (const body of [{ code: fresh }, { code: "unknown" }, {}]) {
      const refused = await renew(body);
      assert.equal(refused.status, 403, "ссылка — один раз");
      assert.ok(refused.json.error && !refused.json.error.startsWith("server."), "отказ — словами");
      assert.equal(refused.headers["set-cookie"], undefined);
    }
    assert.equal((await renew(null)).status, 403);
  });
});

test("POST /login: чужая просьба — страницы или пользователя — ссылку не сжигает; режим изменения доступа в новую сессию не переходит", async () => {
  let same = false;
  await withPanel(async ({ port, otp }) => {
    const owner = { Origin: `http://127.0.0.1:${port}` };
    const code = async () => {
      const issued = await call(port, "POST", "/api/launch-code", { headers: { Authorization: launchAuthorization(SECRET).header } });
      return new URL(issued.json.url).searchParams.get("code");
    };
    const renew = (value, headers) => call(port, "POST", "/login", { body: { code: value }, headers });
    const first = await code();
    for (const headers of [{ Origin: "http://evil.example" }, owner]) {
      const refused = await renew(first, headers);
      assert.equal(refused.status, 403);
      assert.equal(refused.headers["set-cookie"], undefined);
      assert.equal(refused.json.csrf, undefined);
    }
    same = true;
    assert.equal((await renew(first, owner)).status, 200, "владелец входит по той же ссылке");

    const s = await login(port);
    assert.equal((await s.send("POST", "/api/elevate", { code: otp.code() })).status, 200);
    const until = async (headers) => (await call(port, "GET", "/api/state", { headers })).json.guard.elevatedUntil;
    assert.ok(await until({ Cookie: s.cookie, "X-CSRF-Token": s.csrf }) > 0, "в прежней сессии режим включён");
    const entered = await renew(await code(), { ...owner, Cookie: s.cookie });
    assert.equal(entered.status, 200);
    const fresh = { Cookie: entered.headers["set-cookie"][0].split(";")[0], "X-CSRF-Token": entered.json.csrf };
    assert.equal(await until(fresh), 0, "в новой — нет");
    const change = await call(port, "POST", "/api/projects", { body: { id: "home", name: "Home", workDir: "x" }, headers: { ...owner, ...fresh } });
    assert.equal(change.status, 403);
    assert.equal(change.json.needs, "code");
  }, { enrolled: true, samePeer: async () => same });
});

test("без входа — страница HTML на языке панели: как открыть Liver на этой системе, команды — под «Для разработчика», строгая CSP", async () => {
  await withPanel(async ({ port, env }) => {
    const { translator } = await import("../console-core/i18n.mjs");
    const where = process.platform === "win32" ? "server.signin.text_win" : process.platform === "darwin" ? "server.signin.text_mac" : "server.signin.text_linux";
    for (const lang of ["ru", "en"]) {
      mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
      writeFileSync(join(env.AGENT_CONSOLE_HOME, "settings.json"), JSON.stringify({ language: lang }));
      const tr = translator(lang);
      // Корень без сессии, отдельная страница /signin и использованная ссылка входа — одна и та же страница.
      for (const [path, status, reason] of [["/", 401, null], ["/signin", 200, null], ["/login?code=used", 403, "server.login_link_used"]]) {
        const res = await call(port, "GET", path);
        assert.equal(res.status, status, path);
        assert.match(res.headers["content-type"], /^text\/html/, path);
        assert.match(res.text, new RegExp(`^<!DOCTYPE html><html lang="${lang}">`), path);
        const text = res.text.replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
        for (const key of ["server.signin.title", where, "server.signin.tray", "server.signin.developers"]) assert.ok(text.includes(tr(key)), `${lang} ${path}: ${key}`);
        if (reason) assert.ok(text.includes(tr(reason)), `${lang} ${path}: причина`);
        // Команда — внутри свёрнутого <details>, а не в тексте страницы.
        assert.match(res.text, /<details><summary>[^<]+<\/summary><p>[^<]+<\/p><code>node web-panel\/open\.mjs --browser<\/code><\/details>/, path);
        assert.doesNotMatch(res.text, /<script/i, "скриптов нет");
        const csp = res.headers["content-security-policy"];
        assert.match(csp, /default-src 'none'/);
        const nonce = /style-src 'nonce-([A-Za-z0-9_-]+)'/.exec(csp)?.[1];
        assert.ok(nonce && res.text.includes(`<style nonce="${nonce}">`), "стиль — только со своим nonce");
        assert.equal(res.headers["x-frame-options"], "DENY");
      }
    }
    // В словаре нет разметки, но страница экранирует всё равно: «<» в тексте не становится тегом.
    const server = serverFile("server-static.mjs");
    assert.match(server, /escapeHtml\(tr\(reasonKey\)\)/);
    // JSON без сессии — без команд консоли (они на странице входа, под «Для разработчика»).
    const api = await call(port, "GET", "/api/state");
    assert.equal(api.status, 401);
    assert.doesNotMatch(api.json.error, /open\.mjs/);
  });
});

test("файлы обновились без перезапуска: сервер отдаёт страницу своей версии и говорит, что на диске другая", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-public-"));
  let changed = false;
  try {
    writeFileSync(join(dir, "index.html"), "страница 1");
    writeFileSync(join(dir, "app.js"), "код 1");
    await withPanel(async ({ port }) => {
      const s = await login(port);
      assert.equal((await s.get("/api/state")).json.outdated, false);
      writeFileSync(join(dir, "index.html"), "страница 2");
      writeFileSync(join(dir, "new.js"), "новый файл");
      rmSync(join(dir, "app.js"));
      changed = true;
      assert.equal((await s.get("/")).text, "страница 1");
      assert.equal((await s.get("/app.js")).text, "код 1");
      assert.equal((await s.get("/new.js")).status, 404);
      assert.equal((await s.get("/api/state")).json.outdated, true);
    }, { publicDir: dir, codeChanged: () => changed });
  } finally { removeTestDir(dir); }
});

test("другая версия на диске: по содержимому, не чаще раза в минуту и в фоне; без правок файлы не перечитываются; сбой чтения ответа не меняет", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-stamp-"));
  // Только своя папка: серверы прежних тестов ещё могут сверять в фоне настоящий код.
  const reads = [];
  const real = fs.promises.readFile;
  fs.promises.readFile = function counting(path, ...rest) { if (String(path).startsWith(dir)) reads.push(basename(String(path))); return real.call(this, path, ...rest); };
  syncBuiltinESMExports();
  // Каждая запись — со своим временем: часы файловой системы могут не сдвинуться между двумя подряд.
  let written = Date.now() - 1_000_000;
  const write = (path, text) => { written += 1000; writeFileSync(path, text); utimesSync(path, new Date(written), new Date(written)); };
  try {
    const x = join(dir, "a", "x.mjs");
    mkdirSync(join(dir, "a"));
    write(x, "1");
    writeFileSync(join(dir, "b.json"), "{}");
    let time = 0;
    const outdated = watchCode({ dirs: [dir], now: () => time, startedAt: Infinity });
    /** Следующая минута: вопрос начинает сверку и отвечает прежним, ответ — после её конца. */
    const nextMinute = async () => { time += 60_000; const before = outdated(); await outdated.settled(); reads.sort(); return [before, outdated(), reads.splice(0)]; };
    await outdated.settled();
    assert.deepEqual([outdated(), reads.sort().splice(0)], [false, ["b.json", "x.mjs"]], "при запуске код прочитан один раз");

    write(x, "2");
    time += 59_999;
    outdated();
    await outdated.settled();
    assert.deepEqual([outdated(), reads], [false, []], "минута не прошла — диск не трогаем");
    time -= 59_999;
    assert.deepEqual(await nextMinute(), [false, true, ["x.mjs"]], "читается только изменившийся файл; вопрос сверки не ждёт");
    assert.deepEqual(await nextMinute(), [true, true, []], "правок нет — ни одного чтения");
    write(x, "1");
    assert.deepEqual(await nextMinute(), [true, false, ["x.mjs"]], "другое время, то же содержимое — та же версия");
    writeFileSync(join(dir, "readme.txt"), "не код");
    assert.deepEqual(await nextMinute(), [false, false, []]);
    writeFileSync(join(dir, "new.mjs"), "новый файл");
    assert.equal((await nextMinute())[1], true);
    rmSync(join(dir, "new.mjs"));
    assert.equal((await nextMinute())[1], false);

    renameSync(x, join(dir, "x.tmp"));
    assert.equal((await nextMinute())[1], true, "файла нет — другая версия");
    fs.promises.readFile = async () => { throw new Error("обновляется"); };
    syncBuiltinESMExports();
    write(x, "1");
    assert.equal((await nextMinute())[1], true, "не прочиталось — прежний ответ");
  } finally {
    fs.promises.readFile = real;
    syncBuiltinESMExports();
    removeTestDir(dir);
  }
  const live = watchCode({ onProblem: (error) => assert.fail(error) });
  await live.settled();
  assert.equal(live(), false, "настоящие папки читаются");
});

test("другая версия на диске: правка с тем же размером и временем видна", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-stamp-same-"));
  try {
    const file = join(dir, "x.mjs");
    const at = new Date(Date.now() - 1_000_000);
    const write = (text) => { writeFileSync(file, text); utimesSync(file, at, at); };
    write("1");
    const before = statSync(file);
    let time = 0;
    const outdated = watchCode({ dirs: [dir], now: () => time, startedAt: Infinity });
    await outdated.settled();
    // Часы файловой системы идут шагами: пишем, пока время перемены (ctime) не сдвинется.
    do { await new Promise((ok) => setTimeout(ok, 5)); write("2"); } while (statSync(file).ctimeMs === before.ctimeMs);
    const after = statSync(file);
    assert.deepEqual([after.size, after.mtimeMs], [before.size, before.mtimeMs]);
    time += 60_000;
    outdated();
    await outdated.settled();
    assert.equal(outdated(), true);
  } finally { removeTestDir(dir); }
});

test("код сменился до первой удавшейся сверки — «другая версия», а не исходная; сбой первой сверки виден и повторяется скоро", async () => {
  const root = mkdtempSync(join(tmpdir(), "ac-stamp-late-"));
  const dir = join(root, "code");
  const HOUR = 3600_000;
  let time = 0;
  try {
    // Папки ещё нет (обновление как раз меняет файлы) — первая сверка не удалась.
    const problems = [];
    const startedAt = Date.now() - HOUR;   // сервер запущен час назад, файлы — новее
    const outdated = watchCode({ dirs: [dir], now: () => time, startedAt, onProblem: (error) => problems.push(error.code) });
    await outdated.settled();
    assert.deepEqual([outdated(), problems], [false, ["ENOENT"]]);
    mkdirSync(dir);
    writeFileSync(join(dir, "x.mjs"), "новая версия");
    time += 5_000;
    outdated();
    await outdated.settled();
    assert.equal(outdated(), true, "повтор — через секунды, и обновлённый код не принят за исходный");
    time += 60_000;
    outdated();
    await outdated.settled();
    assert.equal(outdated(), true, "и дальше — до перезапуска");
    // Правка во время первой сверки: время файла — позже запуска, хотя содержимое читается впервые.
    const during = watchCode({ dirs: [dir], now: () => time, startedAt });
    await during.settled();
    assert.equal(during(), true);
    // Сервер запущен после правки — версия та же.
    const fresh = watchCode({ dirs: [dir], now: () => time, startedAt: Date.now() + HOUR });
    await fresh.settled();
    assert.equal(fresh(), false);
  } finally { removeTestDir(root); }
});

test("чужой Host отвергается (DNS rebinding)", async () => {
  await withPanel(async ({ port }) => {
    const res = await call(port, "POST", "/api/launch-code", { headers: { Host: `evil.example:${port}`, Authorization: launchAuthorization(SECRET).header } });
    assert.equal(res.status, 421);
  });
});

test("вход — только от того же пользователя; чужая попытка ссылку не сжигает, а одна ссылка пускает один раз", async () => {
  let same = false;
  let release;
  let gate = null;
  const seen = [];
  const samePeer = async (peer) => { seen.push(peer); if (gate) await gate; return same; };
  await withPanel(async ({ port }) => {
    const link = async () => {
      const issued = await call(port, "POST", "/api/launch-code", { headers: { Authorization: launchAuthorization(SECRET).header } });
      const url = new URL(issued.json.url);
      return url.pathname + url.search;
    };
    const first = await link();
    const refused = await call(port, "GET", first);
    assert.equal(refused.status, 403);
    assert.equal(refused.headers["set-cookie"], undefined);
    assert.equal(seen[0].serverPort, port);
    assert.ok(seen[0].clientPort > 0 && seen[0].clientPort !== port);
    same = true;
    assert.equal((await call(port, "GET", first)).status, 303, "владелец входит по той же ссылке");
    assert.equal((await call(port, "GET", first)).status, 403);
    assert.equal((await call(port, "GET", "/login?code=unknown")).status, 403);
    assert.equal(seen.length, 2, "без верного кода система не опрашивается");

    // Два запроса с одной ссылкой ждут проверку одновременно.
    const second = await link();
    gate = new Promise((r) => { release = r; });
    const both = [call(port, "GET", second), call(port, "GET", second)];
    while (seen.length < 4) await new Promise((r) => setTimeout(r, 10));
    release();
    assert.deepEqual((await Promise.all(both)).map((r) => r.status).sort(), [303, 403]);
  }, { samePeer });
});

// Неиспользованные коды входа не копятся всё время жизни сервера: срок и предел числа.
test("неиспользованные коды входа: истёкший не пускает, разом помнится не больше MAX_LOGIN_CODES", async () => {
  await withPanel(async ({ port, clock }) => {
    const link = async () => {
      const issued = await call(port, "POST", "/api/launch-code", { headers: { Authorization: launchAuthorization(SECRET).header } });
      assert.equal(issued.status, 200);
      const url = new URL(issued.json.url);
      return url.pathname + url.search;
    };
    const stale = await link();
    clock.advance(61_000);
    assert.equal((await call(port, "GET", stale)).status, 403, "срок ссылки прошёл");
    const links = [];
    for (let i = 0; i <= MAX_LOGIN_CODES; i++) links.push(await link());
    assert.equal((await call(port, "GET", links[0])).status, 403, "сверх предела самая старая ссылка забыта");
    assert.equal((await call(port, "GET", links[1])).status, 303, "остальные — в силе");
    assert.equal((await call(port, "GET", links.at(-1))).status, 303);
  });
});

test("подпись запроса ссылки одноразовая: перехваченный заголовок не повторить", async () => {
  await withPanel(async ({ port }) => {
    const { header } = launchAuthorization(SECRET);
    assert.equal((await call(port, "POST", "/api/launch-code", { headers: { Authorization: header } })).status, 200);
    assert.equal((await call(port, "POST", "/api/launch-code", { headers: { Authorization: header } })).status, 401);
  });
});

test("open.mjs: процесс, занявший порт, не получает секрета и не подсовывает ссылку", async () => {
  // Самозванец отвечает «как панель», записывает всё, что ему прислали, и
  // пытается угадать подписи. Секрет не должен оказаться ни в одном запросе.
  const seen = [];
  const squatter = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push(JSON.stringify({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() }));
      res.setHeader("Content-Type", "application/json");
      if (req.url.startsWith("/api/health")) return res.end(JSON.stringify({ ok: true, proof: "x".repeat(43) }));
      res.end(JSON.stringify({ url: `http://127.0.0.1:${squatter.address().port}/login?code=phish`, proof: "y".repeat(43) }));
    });
  });
  await new Promise((r) => squatter.listen(0, "127.0.0.1", r));
  try {
    const opened = [];
    let started = false;
    await assert.rejects(openPanel({
      settings: { port: squatter.address().port, secret: SECRET },
      startServer: () => { started = true; }, openUrl: (u) => opened.push(u),
    }), /отвечает не эта панель|other than this panel/);
    assert.deepEqual(opened, [], "ссылка самозванца не открыта");
    assert.equal(started, false, "свой сервер поверх занятого порта не поднимается");
    assert.ok(seen.length > 0, "самозванца действительно спрашивали");
    assert.ok(!seen.join(" ").includes(SECRET), "секрет не ушёл самозванцу");
  } finally { squatter.close(); }
});

test("open.mjs: со своей панелью ссылка проверяется и открывается", async () => {
  await withPanel(async ({ port }) => {
    const opened = [];
    const url = await openPanel({ settings: { port, secret: SECRET }, startServer: () => {}, openUrl: (u) => opened.push(u) });
    assert.deepEqual(opened, [url]);
    const res = await call(port, "GET", new URL(url).pathname + new URL(url).search);
    assert.equal(res.status, 303, "ссылка рабочая");
    const health = await call(port, "GET", "/api/health?nonce=abcdefghijklmnop1234");
    assert.equal(health.json.proof, sign(SECRET, "health", "abcdefghijklmnop1234"));
    assert.ok(!health.text.includes(SECRET));
  });
});

test("ссылка входа одноразовая", async () => {
  await withPanel(async ({ port }) => {
    const session = await login(port);
    assert.equal((await call(port, "GET", session.path)).status, 403, "повторный вход по той же ссылке запрещён");
    assert.equal((await call(port, "GET", "/login?code=guess")).status, 403);
  });
});

test("одной cookie мало: браузер отдаёт её любому порту 127.0.0.1", async () => {
  // Cookie не разделяются по портам (RFC 6265, §8.5): её получит dev-сервер
  // агента, которого оператор открыл в том же браузере. С ней одной API закрыт
  // целиком — и чтение, и выдача токена страницы.
  await withPanel(async ({ port, root }) => {
    const s = await login(port);
    const stolen = { Cookie: s.cookie };
    const origin = `http://127.0.0.1:${port}`;
    assert.equal((await call(port, "GET", "/api/state", { headers: stolen })).status, 403);
    assert.equal((await call(port, "GET", "/api/session", { headers: stolen })).status, 403, "токен по cookie не выдаётся");
    assert.equal((await call(port, "GET", "/api/agents/x/prompt", { headers: stolen })).status, 403);
    const forged = await call(port, "POST", "/api/projects", {
      body: { id: "evil", workDir: join(root, "w") }, headers: { ...stolen, Origin: origin, "X-CSRF-Token": "guess" },
    });
    assert.equal(forged.status, 403);
    assert.equal((await s.get("/api/state")).json.projects.length, 0, "ничего не изменилось");
  });
});

test("две вкладки: новый вход ярлыком не выселяет старую вкладку", async () => {
  // Cookie одна на браузер, токен страницы — свой у вкладки. Второй вход
  // переписывает cookie, но первая вкладка при обновлении не падает в «нет токена
  // сессии страницы».
  await withPanel(async ({ port }) => {
    const first = await login(port);
    const issued = await call(port, "POST", "/api/launch-code", { headers: { Authorization: launchAuthorization(SECRET).header } });
    const url = new URL(issued.json.url);
    const second = await call(port, "GET", url.pathname + url.search, { headers: { Cookie: first.cookie } });
    assert.equal(second.status, 303);
    const newCookie = second.headers["set-cookie"][0].split(";")[0];
    const secondCsrf = /#k=(.+)$/.exec(second.headers.location)[1];
    assert.notEqual(newCookie, first.cookie);
    const origin = `http://127.0.0.1:${port}`;
    assert.equal((await call(port, "GET", "/api/state", { headers: { Cookie: newCookie, "X-CSRF-Token": first.csrf } })).status, 200, "старая вкладка жива");
    assert.equal((await call(port, "GET", "/api/state", { headers: { Cookie: newCookie, "X-CSRF-Token": secondCsrf } })).status, 200, "новая вкладка жива");
    assert.equal((await call(port, "POST", "/api/actions", { body: { action: "refresh" }, headers: { Cookie: newCookie, Origin: origin, "X-CSRF-Token": first.csrf } })).status !== 403, true, "и может менять");

    // Вход другого браузера (без нашей cookie) — другая группа: его токен с нашей
    // cookie не проходит, и наш — с его.
    const other = await login(port);
    assert.equal((await call(port, "GET", "/api/state", { headers: { Cookie: newCookie, "X-CSRF-Token": other.csrf } })).status, 403);
    assert.equal((await call(port, "GET", "/api/state", { headers: { Cookie: other.cookie, "X-CSRF-Token": first.csrf } })).status, 403);
  });
});

test("изменения: без CSRF-токена и с чужим Origin — отказ", async () => {
  await withPanel(async ({ port, root }) => {
    const s = await login(port);
    const body = { id: "home", name: "Дом", workDir: join(root, "w") };
    const origin = `http://127.0.0.1:${port}`;
    assert.equal((await call(port, "POST", "/api/projects", { body, headers: { Cookie: s.cookie, Origin: origin } })).status, 403);
    assert.equal((await call(port, "POST", "/api/projects", { body, headers: { Cookie: s.cookie, Origin: "http://evil.example", "X-CSRF-Token": s.csrf } })).status, 403);
    assert.equal((await s.get("/api/state")).json.projects.length, 0, "ничего не изменилось");
    assert.equal((await s.send("POST", "/api/projects", body)).status, 200);
    assert.equal((await s.get("/api/state")).json.projects[0].id, "home");
  });
});

// Маршруты API — из таблиц routes модулей сервера (web-panel/server-*.mjs) и поток консоли: каждый,
// а не один для примера. Пример пути строится из регулярного выражения маршрута.
const ROUTE_SAMPLES = ["home-bot", "42", "-42", "t-0123abcd", "en", "claude"];
function apiRoutes() {
  const src = serverSource;
  const routes = [...src.matchAll(/^\s*\["(GET|POST|PUT|PATCH|DELETE)", \/(\^\\\/api\\\/[^\n]*?\$)\/,/gm)].map((m) => {
    const re = new RegExp(m[2]);
    // Необязательные части (?:…)? опускаются, каждая группа (…) — подходящим примером.
    const path = m[2].slice(1, -1).replace(/\\\//g, "/").replace(/\(\?:[^()]*\)\?/g, "").replace(/\(([^()]+)\)/g, (group) => {
      const part = new RegExp(`^${group}$`);
      const sample = ROUTE_SAMPLES.find((x) => part.test(x));
      assert.ok(sample, `${m[2]}: нет примера для ${group}`);
      return sample;
    });
    assert.match(path, re, `${m[1]} ${m[2]}: пример пути не подходит маршруту`);
    return [m[1], path];
  });
  const entries = src.match(/^\s*\["(GET|POST|PUT|PATCH|DELETE)", \//gm).length;
  assert.equal(routes.length, entries, "каждая строка таблицы routes разобрана (маршрут другой формы — допишите разбор)");
  routes.push(["GET", "/api/terminals/home-bot/stream"]);
  // До проверки сессии — только выдача ссылки входа (подпись секретом) и здоровье (подпись над nonce).
  const open = [...src.matchAll(/url\.pathname === "(\/api\/[^"]+)"/g)].map((m) => m[1]).sort();
  return { routes, open };
}

test("каждый маршрут /api/*: без входа — 401, без токена вкладки — 403, изменяющий с чужим Origin — 403", async () => {
  const { routes, open } = apiRoutes();
  assert.ok(routes.length > 60, `маршруты находятся (${routes.length})`);
  assert.deepEqual(open, ["/api/health", "/api/launch-code"], "новый маршрут мимо сессии — только осознанно");
  await withPanel(async ({ port }) => {
    const s = await login(port);
    const origin = `http://127.0.0.1:${port}`;
    for (const [method, path] of routes) {
      const body = method === "GET" || method === "DELETE" ? undefined : {};
      assert.equal((await call(port, method, path, { body, headers: { Origin: origin } })).status, 401, `${method} ${path}: без cookie`);
      assert.equal((await call(port, method, path, { body, headers: { Cookie: s.cookie, Origin: origin } })).status, 403, `${method} ${path}: без X-CSRF-Token`);
      assert.equal((await call(port, method, path, { body, headers: { Cookie: s.cookie, Origin: origin, "X-CSRF-Token": "x".repeat(32) } })).status, 403, `${method} ${path}: чужой токен`);
      if (method !== "GET") {
        assert.equal((await call(port, method, path, { body, headers: { Cookie: s.cookie, "X-CSRF-Token": s.csrf } })).status, 403, `${method} ${path}: без Origin`);
        assert.equal((await call(port, method, path, { body, headers: { Cookie: s.cookie, Origin: "http://evil.example", "X-CSRF-Token": s.csrf } })).status, 403, `${method} ${path}: чужой Origin`);
      }
    }
  });
});

test("агент заводится целиком, а токен не уходит наружу ни в одном ответе", async () => {
  await withPanel(async ({ port, root, env, otp }) => {
    const s = await login(port);
    assert.equal((await s.send("POST", "/api/elevate", { code: otp.code() })).status, 200);
    await s.send("POST", "/api/projects", { id: "home", name: "Дом", workDir: join(root, "w") });
    const created = await s.send("POST", "/api/agents", {
      id: "home-bot", project: "home", purpose: "Дом", defaultModel: "claude-opus-5-5", token: TOKEN, allowedUsers: ["42"],
    });
    assert.equal(created.status, 200, created.text);
    assert.ok(!created.text.includes(TOKEN));
    const agent = created.json.agents[0];
    assert.equal(agent.tokenSet, true);
    assert.deepEqual(agent.access.allowFrom, ["42"]);
    assert.equal(agent.access.dmPolicy, "allowlist");

    const replaced = await s.send("PUT", "/api/agents/home-bot/token", { token: TOKEN.replace("B", "C") });
    assert.deepEqual(replaced.json, { tokenSet: true });
    const everything = [(await s.get("/api/state")).text, (await s.get("/api/agents/home-bot/prompt")).text].join("");
    assert.ok(!everything.includes(TOKEN) && !everything.includes(TOKEN.replace("B", "C")), "значение токена не отдаётся");
    // Каталог моделей Claude — из console-core/claude-models.json; агент на прошлой модели
    // (claude-opus-5-5) остаётся на ней, панель его не переводит.
    const state = (await s.get("/api/state")).json;
    assert.deepEqual([state.models, state.legacyModels, state.defaultModels.claude], [CLAUDE_MODELS, CLAUDE_LEGACY_MODELS, DEFAULT_CLAUDE_MODEL]);
    assert.deepEqual([state.agents[0].defaultModel, state.agents[0].model], ["claude-opus-5-5", "claude-opus-5-5"]);
    const env2 = readFileSync(join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, "home-bot", ".env"), "utf8");
    assert.equal(env2, `TELEGRAM_BOT_TOKEN=${TOKEN.replace("B", "C")}\n`);

    const wrong = await s.send("PUT", "/api/agents/home-bot/token", { token: "not-a-token" });
    assert.equal(wrong.status, 400);
    assert.ok(!wrong.text.includes("not-a-token"), "ошибка не повторяет введённое");
    assert.equal(accessStatus("claude", "home-bot", { env }).state, "approved", "список нового агента сразу одобрен");
  }, { enrolled: true });
});

test("таймеры: завести, изменить, пауза, сработать, удалить; без CSRF — отказ", async () => {
  await withPanel(async ({ port, root }) => {
    const s = await login(port);
    await s.send("POST", "/api/projects", { id: "home", name: "Дом", workDir: join(root, "w") });
    await s.send("POST", "/api/agents", { id: "home-bot", project: "home", purpose: "Дом", defaultModel: "claude-opus-5-5", token: TOKEN });

    const created = await s.send("POST", "/api/agents/home-bot/timers", { title: "Почта", every: "1h", prompt: "Проверь почту и доложи", whenOffline: "start" });
    assert.equal(created.status, 200, created.text);
    const id = created.json.timer.id;
    assert.match(id, /^t-[0-9a-f]{8}$/);
    // Язык не выбран — английский; сетка от момента создания — с «from».
    assert.match(created.json.timer.scheduleText, /^every hour(, from \d{1,2}:\d\d\s?[AP]M)?$/);
    assert.match(created.json.timer.scheduleRaw, /^60m · \d{4}-/, "сырое расписание — для «Подробнее»");
    assert.equal(created.json.timer.state, "on");
    assert.equal(created.json.timer.agentName, "Дом");
    assert.equal(created.json.timer.project, "home");
    assert.equal(created.json.timer.until, null, "бессрочный по умолчанию");

    const unauthorized = await call(port, "POST", "/api/agents/home-bot/timers", { body: { title: "x", every: "1h", prompt: "x" }, headers: { Cookie: s.cookie, Origin: `http://127.0.0.1:${port}` } });
    assert.equal(unauthorized.status, 403, "без токена страницы таймер не заводится");
    assert.equal((await s.send("POST", "/api/agents/nobody/timers", { title: "x", every: "1h", prompt: "x" })).status, 404);
    assert.equal((await s.send("POST", "/api/agents/home-bot/timers", { title: "x", every: "1h", cron: "0 9 * * *", prompt: "x" })).status, 400, "либо интервал, либо cron");

    const edited = await s.send("PATCH", `/api/timers/${id}`, { cron: "0 9 * * 1-5", tz: "Europe/Moscow", until: "2030-01-01T00:00:00.000Z" });
    assert.equal(edited.json.timer.schedule.kind, "cron");
    assert.equal(edited.json.timer.until, "2030-01-01T00:00:00.000Z");
    const paused = await s.send("PATCH", `/api/timers/${id}`, { enabled: false });
    assert.equal(paused.json.timer.enabled, false);
    const fired = await s.send("POST", `/api/timers/${id}/fire`);
    assert.equal(fired.status, 200, fired.text);
    assert.equal(fired.json.timer.lastResult.status, "queued", "агент не запущен — событие ждёт, панель его поднимет");

    const agentTimers = await s.get("/api/agents/home-bot/timers");
    assert.equal(agentTimers.json.timers.length, 1);
    assert.equal(agentTimers.json.history.length, 1);
    const state = await s.get("/api/state");
    assert.equal(state.json.agents[0].timers.total, 1);
    // Колонка «Таймеры» обзора: коротко и без текста задания — набор полей равенством.
    assert.deepEqual(Object.keys(state.json.timers[0]).sort(), ["agent", "agentName", "enabled", "id", "nextFireAt", "scheduleText", "state", "status", "title"]);
    assert.equal(state.json.timers[0].state, "paused");
    assert.equal(state.json.timers[0].status, "queued");
    assert.equal((await s.get("/api/timers")).json.timers.length, 1);
    // Расписание дня: сработавший вручную виден прошедшим запуском с пометкой.
    const today = await s.get("/api/timers/today");
    assert.equal(today.status, 200, today.text);
    const manual = today.json.runs.filter((r) => r.timerId === id && r.manual);
    assert.deepEqual(manual.map((r) => r.status), ["queued"]);
    assert.ok(today.json.runs.every((r) => r.at >= today.json.dayStart && r.at < today.json.dayEnd));
    assert.ok(!today.json.runs.some((r) => "prompt" in r), "текст задания в расписание не уходит");

    // Срок прошёл — «закончился» (по сроку, не по последнему итогу); «Запустить сейчас» — отказ.
    const ended = await s.send("PATCH", `/api/timers/${id}`, { enabled: true, until: "2020-01-01T00:00:00.000Z" });
    assert.equal(ended.status, 200, ended.text);
    assert.equal(ended.json.timer.state, "ended");
    const refused = await s.send("POST", `/api/timers/${id}/fire`);
    assert.equal(refused.status, 400, refused.text);
    assert.match(refused.json.error, /ended/);
    assert.equal((await s.get("/api/state")).json.agents[0].timers.active, 0, "закончившийся не считается действующим");

    assert.equal((await s.send("DELETE", `/api/timers/${id}`)).json.deleted, id);
    assert.equal((await s.get("/api/timers")).json.timers.length, 0);
    assert.equal((await s.send("DELETE", "/api/timers/t-00000000")).status, 400);
  });
});

test("доступ: группа с людьми лички по умолчанию, удаление, предупреждения", async () => {
  await withPanel(async ({ port, root, otp }) => {
    const s = await login(port);
    assert.equal((await s.send("POST", "/api/elevate", { code: otp.code() })).status, 200);
    await s.send("POST", "/api/projects", { id: "home", name: "Дом", workDir: join(root, "w") });
    await s.send("POST", "/api/agents", { id: "home-bot", project: "home", token: TOKEN, allowedUsers: ["42"] });
    let access = (await s.send("PUT", "/api/agents/home-bot/access/groups/-1001", {})).json;
    assert.deepEqual(access.groups, [{ id: "-1001", requireMention: true, allowFrom: ["42"] }]);
    assert.ok(access.warnings.some((w) => /yes <(код|code)>/.test(w)), "пояснения — на языке панели");
    access = (await s.send("POST", "/api/agents/home-bot/access/users", { userId: "77" })).json;
    assert.deepEqual(access.allowFrom, ["42", "77"]);
    access = (await s.send("DELETE", "/api/agents/home-bot/access/users/42")).json;
    assert.deepEqual(access.allowFrom, ["77"]);
    access = (await s.send("DELETE", "/api/agents/home-bot/access/groups/-1001")).json;
    assert.deepEqual(access.groups, []);
    assert.equal((await s.send("POST", "/api/agents/home-bot/access/users", { userId: "abc" })).status, 400);
    assert.equal((await s.send("PUT", "/api/agents/nobody/prompt", { prompt: "x" })).status, 404);
  }, { enrolled: true });
});

// Группы, где бот есть, но не разрешены (console-core/seen-groups.mjs): карточка доступа показывает
// их у агента любого движка; «Разрешить» — то же добавление группы, под код.
test("доступ: группы, где бот есть, но не разрешены — в карточке у Claude и Codex; разрешить — только по коду", async () => {
  await withPanel(async ({ port, root, env, otp }) => {
    const s = await login(port);
    await agentWithOwner(s, root, otp);
    const now = new Date().toISOString();
    const seenFile = (dir) => writeFileSync(join(dir, "seen-groups.json"), JSON.stringify({ version: 1, groups: [{ id: "-1001", title: "Друзья", firstSeen: now, lastSeen: now }, { id: "-1002", title: "Работа", firstSeen: now, lastSeen: now }] }));
    seenFile(join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, "home-bot"));
    const seenOf = async () => (await s.get("/api/state")).json.agents.find((a) => a.id === "home-bot").access.seenGroups;
    assert.deepEqual((await seenOf()).map((g) => [g.id, g.title]), [["-1001", "Друзья"], ["-1002", "Работа"]]);
    const denied = await s.send("PUT", "/api/agents/home-bot/access/groups/-1001", { requireMention: true });
    assert.deepEqual([denied.status, denied.json.needs], [403, "code"], "разрешить — по коду, как добавить вручную");
    assert.equal((await s.send("POST", "/api/elevate", { code: otp.code() })).status, 200);
    const allowed = await s.send("PUT", "/api/agents/home-bot/access/groups/-1001", { requireMention: true });
    assert.equal(allowed.status, 200, allowed.text);
    assert.deepEqual(allowed.json.groups, [{ id: "-1001", requireMention: true, allowFrom: ["42"] }]);
    assert.deepEqual(allowed.json.seenGroups.map((g) => g.id), ["-1002"], "разрешённая из подсказки уходит");

    const toCodex = await s.send("POST", "/api/agents/home-bot/engine", { engine: "codex" });
    assert.equal(toCodex.status, 200, toCodex.text);
    mkdirSync(join(env.AGENT_CONSOLE_CODEX_CHANNELS, "home-bot", "state"), { recursive: true });
    seenFile(join(env.AGENT_CONSOLE_CODEX_CHANNELS, "home-bot", "state"));
    assert.deepEqual((await seenOf()).map((g) => g.id), ["-1002"], "у моста Codex — из его каталога состояния");
  }, { enrolled: true });
});

// Риск группы и подсказка общего режима — по движку (engines.json: groupTextApprovals,
// sharedGroupOrders), а не по имени: у Claude — «yes <код>» и пометка, у моста Codex — просьбы
// участников и отказ.
test("доступ: пояснение о группе и подсказка общего режима — то, что верно для движка", async () => {
  await withPanel(async ({ port, root, otp }) => {
    const s = await login(port);
    await agentWithOwner(s, root, otp);
    assert.equal((await s.send("POST", "/api/elevate", { code: otp.code() })).status, 200);
    const claude = (await s.send("PUT", "/api/agents/home-bot/access/groups/-1001", {})).json;
    assert.ok(claude.warnings.some((w) => /yes <(код|code)>/.test(w)), claude.warnings.join("\n"));
    const toCodex = await s.send("POST", "/api/agents/home-bot/engine", { engine: "codex" });
    assert.equal(toCodex.status, 200, toCodex.text);
    const codex = toCodex.json.agents.find((a) => a.id === "home-bot").access;
    assert.ok(!codex.warnings.some((w) => /yes </.test(w)), "у моста Codex подтверждений в чате нет");
    assert.ok(codex.warnings.some((w) => /подтверждений действий в чате у этого агента нет|no in-chat confirmations/.test(w)), codex.warnings.join("\n"));
    const caps = (await s.get("/api/state")).json.engineCaps;
    assert.deepEqual([caps.claude.groupTextApprovals, caps.claude.sharedGroupOrders], [true, "mark"]);
    for (const id of ["codex", "deepseek", "local"]) assert.deepEqual([caps[id].groupTextApprovals, caps[id].sharedGroupOrders], [false, "refuse"], id);
  }, { enrolled: true });
  // Карточка выбирает тексты по полям движка, а не сравнением имени.
  const app = readFileSync(new URL("../web-panel/public/app-agent.js", import.meta.url), "utf8");
  assert.match(app, /caps\.sharedGroupOrders === "refuse" \? "access\.group\.shared_hint_refuse" : "access\.group\.shared_hint"/);
  assert.match(app, /caps\?\.groupTextApprovals \? "access\.group\.warn_text" : "access\.group\.warn_text_codex"/);
  // Нигде в коде страницы — не только в этом файле.
  assert.doesNotMatch(appScripts().map((name) => readFileSync(new URL(`../web-panel/public/${name}`, import.meta.url), "utf8")).join("\n"), /harness === "codex" \? "access\.group/);
  assert.match(app, /caps\?\.groupTextApprovals \? "access\.group\.warn_dm" : "access\.group\.warn_per_chat"/);
  const ru = JSON.parse(readFileSync(new URL("../locales/ru/web.json", import.meta.url), "utf8"));
  assert.match(ru["access.group.shared_hint"], /пометку/);
  assert.match(ru["access.group.shared_hint_refuse"], /отказывается/);
  for (const key of ["access.group.shared_hint", "access.group.shared_hint_refuse"]) assert.match(ru[key], /Отдельный разговор для каждого чата.*отдельный агент/, key);
});

// --- второй фактор -------------------------------------------------------------

test("смена движка: туда и обратно — тот же бот и одобренный список; на Claude — по коду", async () => {
  await withPanel(async ({ port, root, env, otp }) => {
    const s = await login(port);
    await agentWithOwner(s, root, otp);
    const toCodex = await s.send("POST", "/api/agents/home-bot/engine", { engine: "codex" });
    assert.equal(toCodex.status, 200, toCodex.text);
    assert.ok(!toCodex.text.includes(TOKEN));
    const codex = toCodex.json.agents.find((a) => a.id === "home-bot");
    assert.deepEqual([codex.engine, codex.tokenSet, codex.defaultModel], ["codex", true, "gpt-6.2-sol"]);
    assert.equal(existsSync(join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, "home-bot")), false);
    assert.equal(accessStatus("codex-registry", "home-bot", { env }).state, "approved", "одобрение перешло: люди те же");
    assert.match(toCodex.json.message, /Codex/);

    const denied = await s.send("POST", "/api/agents/home-bot/engine", { engine: "claude" });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.needs, "code");
    assert.equal((await s.send("POST", "/api/elevate", { code: otp.code() })).status, 200);
    const back = await s.send("POST", "/api/agents/home-bot/engine", { engine: "claude", model: "claude-sonnet-5-5" });
    assert.equal(back.status, 200, back.text);
    assert.equal(back.json.agents.find((a) => a.id === "home-bot").engine, "claude");
    assert.equal(readFileSync(join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, "home-bot", ".env"), "utf8"), `TELEGRAM_BOT_TOKEN=${TOKEN}\n`, "токен расшифрован обратно тот же");
    assert.equal(accessStatus("claude", "home-bot", { env }).state, "approved");
    assert.equal((await s.send("POST", "/api/agents/home-bot/engine", { engine: "claude" })).status, 400, "тот же движок — отказ");
  }, { enrolled: true });
});

function accessFile(env, id) {
  return JSON.parse(readFileSync(join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, id, "access.json"), "utf8"));
}

async function agentWithOwner(s, root, otp) {
  assert.equal((await s.send("POST", "/api/elevate", { code: otp.code() })).status, 200);
  assert.equal((await s.send("POST", "/api/projects", { id: "home", name: "Дом", workDir: join(root, "w") })).status, 200);
  assert.equal((await s.send("POST", "/api/agents", { id: "home-bot", project: "home", token: TOKEN, allowedUsers: ["42"] })).status, 200);
  assert.equal((await s.send("POST", "/api/elevate/end")).status, 200);
}

test("2FA не включена: список не меняется вовсе, кроме аварийного «закрыть личку»", async () => {
  await withPanel(async ({ port, root, env }) => {
    const s = await login(port);
    await s.send("POST", "/api/projects", { id: "home", name: "Дом", workDir: join(root, "w") });
    const withUsers = await s.send("POST", "/api/agents", { id: "home-bot", project: "home", token: TOKEN, allowedUsers: ["42"] });
    assert.equal(withUsers.status, 403);
    assert.equal(withUsers.json.needs, "enroll");
    const bare = await s.send("POST", "/api/agents", { id: "home-bot", project: "home", token: TOKEN });
    assert.equal(bare.status, 200, "агента без допущенных завести можно");
    assert.equal(accessFile(env, "home-bot").dmPolicy, "allowlist", "новый агент — только допущенные, не pairing");
    assert.deepEqual(accessFile(env, "home-bot").allowFrom, []);
    const add = await s.send("POST", "/api/agents/home-bot/access/users", { userId: "77" });
    assert.equal(add.status, 403);
    assert.deepEqual(accessFile(env, "home-bot").allowFrom, [], "ничего не дописано");
    assert.equal((await s.send("PUT", "/api/agents/home-bot/access/dm-policy", { policy: "pairing" })).status, 403);
    // Список, вписанный раньше (до 2FA), аварийная остановка не стирает.
    writeFileSync(join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, "home-bot", "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom: ["42"], groups: { "-100": { requireMention: true, allowFrom: ["42"] } } }));
    assert.equal((await s.send("PUT", "/api/agents/home-bot/access/dm-policy", { policy: "disabled" })).status, 200);
    assert.equal(accessFile(env, "home-bot").dmPolicy, "disabled");
    assert.deepEqual(accessFile(env, "home-bot").allowFrom, ["42"], "закрыть личку — не значит стереть список");
    assert.deepEqual(Object.keys(accessFile(env, "home-bot").groups), ["-100"]);
    assert.equal((await s.get("/api/state")).json.guard.enrolled, false);
  });
});

test("2FA включена: без кода ни добавить, ни убрать; с кодом — можно, и список одобрен", async () => {
  await withPanel(async ({ port, root, env, otp }) => {
    const s = await login(port);
    await agentWithOwner(s, root, otp);
    for (const [method, path, body] of [
      ["POST", "/api/agents/home-bot/access/users", { userId: "77" }],
      ["DELETE", "/api/agents/home-bot/access/users/42"],
      ["PUT", "/api/agents/home-bot/access/groups/-1001", {}],
      ["PUT", "/api/agents/home-bot/access/dm-policy", { policy: "pairing" }],
      ["POST", "/api/agents/home-bot/access/approve"],
    ]) {
      const res = await s.send(method, path, body);
      assert.equal(res.status, 403, `${method} ${path}`);
      assert.equal(res.json.needs, "code");
    }
    assert.deepEqual(accessFile(env, "home-bot").allowFrom, ["42"], "ничего не изменилось");
    assert.equal((await s.send("POST", "/api/agents", { id: "other", project: "home", token: TOKEN, allowedUsers: ["77"] })).status, 403, "новый агент с людьми — тоже по коду");

    assert.equal((await s.send("POST", "/api/elevate", { code: otp.code() })).status, 200);
    assert.equal((await s.send("POST", "/api/agents/home-bot/access/users", { userId: "77" })).status, 200);
    assert.equal(accessStatus("claude", "home-bot", { env }).state, "approved", "изменение из панели — одобренное");
    otp.advance(5 * 60_000 + 1);
    assert.equal((await s.send("DELETE", "/api/agents/home-bot/access/users/77")).status, 403, "режим изменения доступа кончается через 5 минут");
  }, { enrolled: true });
});

test("2FA: при создании агента подписан посчитанный список, а не перечитанный файл", async () => {
  await withPanel(async ({ port, root, env, otp }) => {
    const s = await login(port);
    assert.equal((await s.send("POST", "/api/elevate", { code: otp.code() })).status, 200);
    await s.send("POST", "/api/projects", { id: "home", name: "Дом", workDir: join(root, "w") });
    const file = (id) => join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, id, "access.json");
    const plant = (id) => writeFileSync(file(id), JSON.stringify({ ...accessFile(env, id), allowFrom: ["42", "666"] }));
    const make = (id, changeAccess) => createAgent({ id, project: "home", token: TOKEN, allowedUsers: ["42"] }, { env, changeAccess });

    // Правка между расчётом и записью — отказ, и агента в реестре нет.
    assert.throws(() => make("race-bot", (id, transform) => changeAccessApproved("claude", id, (access) => {
      assert.deepEqual([access.dmPolicy, access.allowFrom], ["disabled", []], "основа нового файла никого не впускает");
      const next = transform(access);
      plant(id);
      return next;
    }, { env })));
    assert.equal((await s.get("/api/state")).json.agents.some((a) => a.id === "race-bot"), false);
    assert.notEqual(accessStatus("claude", "race-bot", { env }).state, "approved");

    // Правка сразу после записи в одобренное не попадает.
    make("late-bot", (id, transform) => { changeAccessApproved("claude", id, transform, { env }); plant(id); });
    const status = accessStatus("claude", "late-bot", { env });
    assert.equal(status.state, "drift");
    assert.deepEqual(status.approved.allowFrom, ["42"]);
  }, { enrolled: true });
  // Гонку внутри запроса снаружи не поймать, поэтому путь сервера проверяется по коду.
  const server = serverSource;
  assert.doesNotMatch(server, /writeApproval\(|readProjection\(/, "сервер сам ничего не подписывает и не перечитывает");
});

test("первые шаги: 2FA включается из панели по QR, проект и агент — по одному названию", async () => {
  await withPanel(async ({ port, root, env }) => {
    const s = await login(port);
    const started = await s.send("POST", "/api/guard/enroll", { ownerUserId: "42" });
    assert.equal(started.status, 200);
    assert.equal(typeof started.json.expiresAt, "number", "срок секрета — странице");
    assert.match(started.json.qr, /^<svg [^>]*><rect [^>]*\/><path d="(M\d+ \d+h1v1h-1z)+" fill="#000"\/><\/svg>$/, "QR — одни квадраты, без текста и скриптов");
    assert.match(started.json.uri, /^otpauth:\/\/totp\/Liver:owner\?/);
    const key = base32Decode(started.json.secret.replace(/\s+/g, ""));
    assert.equal((await s.send("POST", "/api/guard/enroll/confirm", { code: "000000" })).status, 400, "неверный код не включает");
    assert.equal((await s.get("/api/state")).json.guard.enrolled, false);
    const confirmed = await s.send("POST", "/api/guard/enroll/confirm", { code: totp(key, 1_900_000_000) });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.json.guard.enrolled, true);
    assert.equal(confirmed.json.guard.ownerUserId, "42", "свой id подставляется новым агентам");
    assert.equal((await s.send("POST", "/api/guard/enroll", {})).status, 409, "второе включение (подмена секрета) из панели — нельзя");

    const project = await s.send("POST", "/api/projects", { name: "Мой дом" });
    assert.equal(project.status, 200);
    assert.equal(project.json.projects[0].id, "moy-dom");
    assert.equal(project.json.projects[0].workDir, join(root, "agent-projects", "moy-dom"));
    // Подтверждение кодом открыло режим изменения доступа: агент с собой — без второго кода.
    const agent = await s.send("POST", "/api/agents", { project: "moy-dom", purpose: "Помощник", token: TOKEN, allowedUsers: ["42"] });
    assert.equal(agent.status, 200);
    assert.equal(agent.json.created, "pomoshchnik");
    assert.deepEqual(accessFile(env, "pomoshchnik").allowFrom, ["42"]);
    assert.equal(accessStatus("claude", "pomoshchnik", { env }).state, "approved");
    const second = await s.send("POST", "/api/agents", { project: "moy-dom", purpose: "Помощник", token: TOKEN });
    assert.equal(second.json.created, "pomoshchnik-2", "занятый id обходится суффиксом");
  });
});

test("2FA: неверный код, повтор кода и блокировка после пяти промахов", async () => {
  await withPanel(async ({ port, root, otp }) => {
    const s = await login(port);
    await agentWithOwner(s, root, otp);
    const code = otp.code();
    assert.equal((await s.send("POST", "/api/elevate", { code })).status, 200);
    await s.send("POST", "/api/elevate/end");
    const replay = await s.send("POST", "/api/elevate", { code });
    assert.equal(replay.status, 403);
    assert.match(replay.json.error, /already been used/);
    for (let i = 0; i < 4; i++) assert.equal((await s.send("POST", "/api/elevate", { code: "000000" })).status, 403);
    const locked = await s.send("POST", "/api/elevate", { code: otp.code() });
    assert.equal(locked.status, 429, "после пяти промахов не проходит и верный");
    assert.equal((await s.send("POST", "/api/agents/home-bot/access/users", { userId: "77" })).status, 403);
  }, { enrolled: true });
});

test("изменение в обход панели: правка поверх запрещена, одобрить — по коду, отменить — без", async () => {
  await withPanel(async ({ port, root, env, otp }) => {
    const s = await login(port);
    await agentWithOwner(s, root, otp);
    const file = join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, "home-bot", "access.json");
    writeFileSync(file, JSON.stringify({ ...accessFile(env, "home-bot"), allowFrom: ["42", "6666"] }));
    const state = (await s.get("/api/state")).json;
    assert.equal(state.agents[0].access.guard.state, "drift");
    assert.ok(state.agents[0].access.guard.changes.some((c) => c.includes("6666")));

    assert.equal((await s.send("POST", "/api/elevate", { code: otp.code() })).status, 200);
    const over = await s.send("POST", "/api/agents/home-bot/access/users", { userId: "77" });
    assert.equal(over.status, 400, "правка поверх неодобренного одобрила бы и его");
    assert.match(over.json.error, /outside the panel/);
    await s.send("POST", "/api/elevate/end");

    assert.equal((await s.send("POST", "/api/agents/home-bot/access/revert")).status, 200);
    assert.deepEqual(accessFile(env, "home-bot").allowFrom, ["42"]);

    writeFileSync(file, JSON.stringify({ ...accessFile(env, "home-bot"), allowFrom: ["42", "6666"] }));
    assert.equal((await s.send("POST", "/api/agents/home-bot/access/approve")).status, 403);
    assert.equal((await s.send("POST", "/api/elevate", { code: otp.code() })).status, 200);
    assert.equal((await s.send("POST", "/api/agents/home-bot/access/approve")).status, 400, "без отпечатка показанного — отказ");
    assert.equal((await s.send("POST", "/api/agents/home-bot/access/approve", { expect: "0".repeat(24) })).status, 400, "чужой отпечаток — отказ");
    const shown = (await s.get("/api/state")).json.agents[0].access.guard.approve;
    assert.ok(shown.changes.some((c) => c.includes("6666")), "панель показывает, что именно одобрится");
    assert.equal((await s.send("POST", "/api/agents/home-bot/access/approve", { expect: shown.hash })).status, 200);
    assert.equal(accessStatus("claude", "home-bot", { env }).state, "approved");
  }, { enrolled: true });
});

test("аварийная остановка без кода не протаскивает неодобренного", async () => {
  await withPanel(async ({ port, root, env, otp }) => {
    const s = await login(port);
    await agentWithOwner(s, root, otp);
    const file = join(env.AGENT_CONSOLE_CLAUDE_CHANNELS, "home-bot", "access.json");
    writeFileSync(file, JSON.stringify({ ...accessFile(env, "home-bot"), allowFrom: ["42", "6666"] }));
    assert.equal((await s.send("PUT", "/api/agents/home-bot/access/dm-policy", { policy: "disabled" })).status, 200);
    assert.deepEqual([accessFile(env, "home-bot").dmPolicy, accessFile(env, "home-bot").allowFrom], ["disabled", ["42"]]);
    assert.equal(accessStatus("claude", "home-bot", { env }).state, "approved");
  }, { enrolled: true });
});

test("слишком большой запрос получает ответ 413, а не обрыв соединения", async () => {
  await withPanel(async ({ port }) => {
    const s = await login(port);
    const res = await call(port, "POST", "/api/projects", {
      body: { id: "x", workDir: "y".repeat(300 * 1024) },
      headers: { Cookie: s.cookie, Origin: `http://127.0.0.1:${port}`, "X-CSRF-Token": s.csrf },
    });
    assert.equal(res.status, 413);
    assert.equal((await s.get("/api/state")).status, 200, "сервер жив");
  });
});

test("статика: только файлы интерфейса, со строгим CSP", async () => {
  await withPanel(async ({ port }) => {
    const s = await login(port);
    const index = await s.get("/");
    assert.equal(index.status, 200);
    assert.match(index.headers["content-security-policy"], /default-src 'self'/);
    // Заголовок окна — с версией этого сервера, как у других программ: «Liver 1.3001».
    const shown = formatVersion(currentVersion());
    assert.match(shown, /^\d+\.\d{4,}$/);
    assert.ok(index.text.includes(`<title>Liver ${shown}</title>`), "в заголовке страницы нет версии");
    assert.equal((await s.get("/api/state")).json.version, shown, "версия для заголовка — в состоянии");
    assert.ok(!/https?:\/\//.test(index.text.replace(/http:\/\/www\.w3\.org[^"]*/g, "")), "без внешних адресов");
    // Каждый скрипт страницы (код страницы — частями app-*.js) сервер отдаёт.
    for (const name of pageScriptTags(index.text)) assert.equal((await s.get(`/${name}`)).status, 200, name);
    // Шрифты отдаёт сама панель — внешний шрифтовый сервис узнавал бы о каждом её открытии.
    const font = await s.get("/onest-cyrillic.woff2");
    assert.equal(font.status, 200);
    assert.equal(font.headers["content-type"], "font/woff2");
    const css = (await s.get("/style.css")).text;
    const fonts = [...css.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1]);
    assert.ok(fonts.length > 0);
    for (const f of fonts) {
      assert.match(f, /^[a-z0-9-]+\.woff2$/, "шрифт — только свой файл");
      assert.equal((await s.get(`/${f}`)).status, 200, f);
    }
    assert.equal((await s.get("/../server.mjs")).status, 404);
    assert.equal((await s.get("/%2e%2e/server.mjs")).status, 404);
  });
});

// --- Статус флота и команды пульта -------------------------------------------
// Супервизор здесь подменён: снимок пишет тест, на команды отвечает тест —
// проверяется сервер, а не PowerShell (тот — tests/Test-AgentStatus.ps1).
async function withPanelOptions(options, fn) {
  const root = mkdtempSync(join(tmpdir(), "ac-web-"));
  const env = { AGENT_CONSOLE_HOME: join(root, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(root, "channels"), ...profileEnv(root) };
  const { server, port } = await startServer({ env, port: 0, secret: SECRET, stopMarkDir: join(root, "stop-marks"), ...cleanPanelOptions(), ...options });
  try { await fn({ port, root, env }); } finally { server.close(); removeTestDir(root); }
}

function fakeSnapshot(env, agents) {
  const dir = join(env.AGENT_CONSOLE_HOME, "runtime");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "status.json"), JSON.stringify({
    version: 1, supervisor: { pid: process.pid, mode: "headless", startedAt: new Date().toISOString() },
    writtenAt: new Date().toISOString(), sleepEnabled: true, agents,
  }));
}

test("память агентов (GET /api/live, часть memory): за входом, по корням из статуса флота, без секретов командной строки", async () => {
  const MB = 1024 * 1024;
  const snapshots = { take: async () => ({ metric: "private", costMs: 1,
    rows: [{ pid: 9, ppid: 1, created: null, name: "claude.exe" }, { pid: 10, ppid: 9, created: null, name: "bun.exe" }, { pid: 11, ppid: 1, created: null, name: "other.exe" }],
    measure: (pids) => new Map(pids.map((p) => [p, { bytes: p * 100 * MB, command: `x --token ${TOKEN}` }])) }) };
  await withPanelOptions({ memory: { snapshots } }, async ({ port, env }) => {
    assert.equal((await call(port, "GET", "/api/live?memory=")).status, 401);
    const s = await login(port);
    fakeSnapshot(env, [{ key: "claude:a", kind: "claude", name: "a", state: "working", label: "работает", pid: 9, rootPids: [9, "x", -1] }]);
    const { tag, data: report } = (await s.get("/api/live?memory=")).json.memory;
    assert.ok(tag);
    assert.deepEqual(report.agents.map((a) => [a.key, a.mb, a.processes.map((p) => p.name)]), [["claude:a", 1900, ["bun.exe", "claude.exe"]]]);
    assert.equal(report.totalMb, 1900);
    assert.ok(report.machine.totalMb > 0);
    assert.ok(!JSON.stringify(report).includes(TOKEN), "токен в командной строке скрыт");
  });
});

test("живое состояние (GET /api/live): метка прямого ответа — точка отсчёта, перемена приходит в ожидающий запрос, вход кончился — ответ и 401", async () => {
  await withPanelOptions({}, async ({ port, env }) => {
    const s = await login(port);
    fakeSnapshot(env, [{ key: "claude:a", kind: "claude", name: "a", state: "idle", label: "простаивает" }]);
    const { tag } = (await s.get("/api/status")).json;
    let answered = false;
    const waiting = s.get(`/api/live?status=${tag}`).then((answer) => { answered = true; return answer; });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(answered, false, "то же самое — запрос ждёт");
    fakeSnapshot(env, [{ key: "claude:a", kind: "claude", name: "a", state: "working", label: "работает" }]);
    const { status } = (await waiting).json;
    assert.equal(status.data.agents[0].state, "working");
    // Та же служба с новым временем — не перемена.
    fakeSnapshot(env, [{ key: "claude:a", kind: "claude", name: "a", state: "working", label: "работает", memoryMb: 77 }]);
    const before = status.data.supervisor;
    writeFileSync(join(env.AGENT_CONSOLE_HOME, "runtime", "status.json"), JSON.stringify({ version: 1, supervisor: { pid: process.pid, mode: before.mode, startedAt: before.startedAt },
      writtenAt: new Date(Date.now() + 1000).toISOString(), sleepEnabled: true, agents: [{ key: "claude:a", kind: "claude", name: "a", state: "working", label: "работает", memoryMb: 77 }] }));
    const same = (await s.get("/api/status")).json;
    assert.equal(same.tag, status.tag);
    assert.notEqual(same.supervisor.writtenAt, before.writtenAt);
    assert.equal((await call(port, "GET", `/api/live?status=${tag}`, { headers: { Cookie: s.cookie } })).status, 403, "одной cookie мало");
    assert.equal((await s.get("/api/live")).status, 404, "ни одной части");
    // Сессия живёт 12 часов: срок вышел посреди ожидания.
    const real = Date.now;
    const held = s.get(`/api/live?status=${same.tag}`);
    await new Promise((r) => setTimeout(r, 300));
    try {
      Date.now = () => real() + 13 * 3600_000;
      assert.equal((await held).status, 200);
      assert.equal((await s.get(`/api/live?status=${same.tag}`)).status, 401);
    } finally { Date.now = real; }
  });
});

test("статус флота: за входом и CSRF, без путей и содержимого журналов", async () => {
  await withPanelOptions({}, async ({ port, env }) => {
    assert.equal((await call(port, "GET", "/api/status")).status, 401);
    const s = await login(port);
    assert.equal((await call(port, "GET", "/api/status", { headers: { Cookie: s.cookie } })).status, 403, "одной cookie мало");
    const empty = (await s.get("/api/status")).json;
    assert.equal(empty.supervisor.running, false);
    assert.equal(empty.supervisor.reason, "not-started");
    assert.match(empty.supervisor.message, /not running/, "язык не выбран — английский");
    assert.equal(empty.supervisor.starting, false);
    markSupervisorStarting(env);
    const starting = (await s.get("/api/status")).json;
    assert.equal(starting.supervisor.starting, true, "открытие панели подняло службу — «запускается», а не «не работает»");
    assert.match(starting.supervisor.message, /starting/);
    rmSync(startingPath(env));
    fakeSnapshot(env, [{ key: "claude:a", kind: "claude", name: "a", state: "working", label: "работает", pid: 9, logPath: "C:/secret/x.jsonl" }]);
    const live = (await s.get("/api/status")).json;
    assert.equal(live.supervisor.running, true);
    assert.equal(live.summary.working, 1);
    assert.ok(!JSON.stringify(live).includes("C:/secret"), "посторонние поля снимка наружу не идут");
    assert.deepEqual(Object.keys(live.agents[0]).sort(),
      ["chats", "disabled", "key", "kind", "label", "lastActivity", "limit", "memoryMb", "model", "name", "outsideTab", "pid", "project", "role", "rootPids", "since", "sinceApprox", "state"]);
    // Чаты агента в режиме «сессия на чат» (docs/ЧАТЫ.md): поля строки чата — равенством,
    // ключ чата — только своего вида, посторонние поля снимка (пути, pid сессии) наружу не идут.
    fakeSnapshot(env, [{ key: "claude:a", kind: "claude", name: "a", state: "working", label: "работает", chats: [
      { key: "dm-1", label: "anna", profile: "full", state: "working", queue: 2, lastActivity: "2026-11-02T10:00:00Z", blocked: null, pid: 77, sessionDir: "C:/secret/chat" },
      { key: "../../x", state: "idle" },
    ] }]);
    const withChats = (await s.get("/api/status")).json.agents[0];
    assert.equal(withChats.chats.length, 1, "чужой вид ключа отброшен");
    assert.deepEqual(Object.keys(withChats.chats[0]).sort(), ["blocked", "key", "label", "lastActivity", "limitUntil", "profile", "queue", "state", "stateLabel"]);
    assert.ok(!JSON.stringify(withChats).includes("secret"), "пути чата наружу не идут");
  });
});

test("команды пульта: Origin, проверка, 409 без супервизора, ответ супервизора доходит", async () => {
  await withPanelOptions({ resultWaitMs: 3000 }, async ({ port, env }) => {
    const s = await login(port);
    const noOrigin = await call(port, "POST", "/api/actions", { body: { action: "refresh" }, headers: { Cookie: s.cookie, "X-CSRF-Token": s.csrf } });
    assert.equal(noOrigin.status, 403, "без Origin панели команда не принимается");
    assert.equal((await s.send("POST", "/api/actions", { action: "refresh" })).status, 409, "супервизора нет — честный отказ");
    fakeSnapshot(env, []);
    assert.equal((await s.send("POST", "/api/actions", { action: "rm-rf" })).status, 400);
    assert.equal((await s.send("POST", "/api/actions", { action: "start" })).status, 400, "агентское действие без агента");
    // Отвечающий «супервизор»: забирает команду и пишет ответ.
    const commands = join(env.AGENT_CONSOLE_HOME, "runtime", "commands");
    const results = join(env.AGENT_CONSOLE_HOME, "runtime", "results");
    const timer = setInterval(() => {
      let names = [];
      try { names = readdirSync(commands).filter((n) => n.endsWith(".json")); } catch { return; }
      for (const name of names) {
        const command = JSON.parse(readFileSync(join(commands, name), "utf8"));
        rmSync(join(commands, name));
        mkdirSync(results, { recursive: true });
        writeFileSync(join(results, name), JSON.stringify({ id: command.id, ok: true, message: `сделал ${command.action} ${command.target}` }));
      }
    }, 50);
    try {
      const done = await s.send("POST", "/api/actions", { action: "restart", target: "claude:a" });
      assert.equal(done.status, 200);
      assert.deepEqual({ ...done.json, id: undefined }, { id: undefined, done: true, ok: true, message: "сделал restart claude:a" });
      assert.equal((await s.get(`/api/actions/${done.json.id}`)).json.done, true);
    } finally { clearInterval(timer); }
  });
});

test("супервизор запускается кнопкой веба — через переданный запуск, только с Origin", async () => {
  const calls = [];
  await withPanelOptions({ startSupervisor: ({ env }) => { calls.push(env.AGENT_CONSOLE_HOME); return "started"; } }, async ({ port, env }) => {
    const s = await login(port);
    const bare = await call(port, "POST", "/api/supervisor/start", { headers: { Cookie: s.cookie, "X-CSRF-Token": s.csrf } });
    assert.equal(bare.status, 403);
    assert.equal(calls.length, 0);
    const res = await s.send("POST", "/api/supervisor/start", {});
    assert.deepEqual(res.json, { result: "started" });
    assert.deepEqual(calls, [env.AGENT_CONSOLE_HOME]);
  });
});

test("журнал агента: только по ключу агента, без обхода каталогов", async () => {
  await withPanelOptions({}, async ({ port }) => {
    const s = await login(port);
    assert.equal((await s.get("/api/logs/secretary/main")).json.available, false);
    assert.equal((await s.get("/api/logs/claude/nobody")).json.available, false);
    for (const evil of ["/api/logs/claude/..", "/api/logs/claude/%2e%2e", "/api/logs/claude/a%5c..%5c..%5cx"]) {
      assert.ok([400, 404].includes((await s.get(evil)).status), evil);
    }
    assert.equal((await s.get("/api/logs/other/x")).status, 404);
  });
});

test("аккаунты: статус, лимит Claude из снимка, вход Codex — ссылкой; почта не уходит", async () => {
  const calls = [];
  const accounts = {
    async status({ force = false } = {}) { calls.push(force ? "refresh" : "status"); return { claude: { connected: true, plan: "Max" }, codex: { connected: false, plan: "", usage: null, loginPending: false } }; },
    loginClaude() { calls.push("claude-login"); return { opened: true }; },
    async loginCodex() { calls.push("codex-login"); return { authUrl: "https://auth.openai.com/oauth/authorize?x=1" }; },
  };
  await withPanel(async ({ port, env }) => {
    mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
    writeFileSync(join(env.AGENT_CONSOLE_HOME, "usage.json"), JSON.stringify({ seven_day: { used_percentage: 7, resets_at: 1_900_100_000 }, captured_at: new Date().toISOString(), agent_id: "x" }));
    assert.equal((await call(port, "GET", "/api/accounts")).status, 401, "без входа закрыто");
    const s = await login(port);
    const view = (await s.get("/api/accounts")).json;
    assert.equal(view.claude.connected, true);
    assert.equal(view.claude.plan, "Max");
    assert.equal(view.claude.usage.seven_day.used_percentage, 7, "расход Claude — из снимка строки состояния");
    assert.equal(view.codex.connected, false);
    assert.equal((await s.send("POST", "/api/accounts/refresh", {})).status, 200);
    assert.deepEqual((await s.send("POST", "/api/accounts/codex/login", {})).json, { authUrl: "https://auth.openai.com/oauth/authorize?x=1" });
    assert.deepEqual((await s.send("POST", "/api/accounts/claude/login", {})).json, { opened: true });
    assert.deepEqual(calls, ["status", "refresh", "codex-login", "claude-login"]);
  }, { accounts });
});

test("мастер: токен бота проверяется у Telegram, а сам токен не возвращается", async () => {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(String(url));
    if (String(url).includes(TOKEN)) return { status: 200, json: async () => ({ ok: true, result: { is_bot: true, username: "my_helper_bot", first_name: "Помощник" } }) };
    return { status: 401, json: async () => ({ ok: false }) };
  };
  await withPanel(async ({ port }) => {
    const s = await login(port);
    const good = (await s.send("POST", "/api/telegram/check-token", { token: TOKEN })).json;
    assert.deepEqual(good, { ok: true, username: "my_helper_bot", name: "Помощник" });
    assert.ok(!JSON.stringify(good).includes(TOKEN), "токен в ответе не повторяется");
    assert.ok(asked[0].startsWith("https://api.telegram.org/bot"), "спрашиваем только Telegram");
    const wrong = (await s.send("POST", "/api/telegram/check-token", { token: "123456789:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC" })).json;
    assert.equal(wrong.ok, false);
    assert.match(wrong.error, /does not recognise/);
    const garbage = (await s.send("POST", "/api/telegram/check-token", { token: "привет" })).json;
    assert.equal(garbage.ok, false);
    assert.equal(asked.length, 2, "мусор в Telegram не отправляется");
  }, { fetchImpl });
});

// Страница агента: «Бот Telegram» показывает @имя бота — getMe по сохранённому токену. Токен в
// ответ не уходит; ответ Telegram помнится по отпечатку токена (второе открытие Telegram не
// спрашивает), без входа — 401, чужой id — 404.
test("страница агента: имя бота — у Telegram по сохранённому токену, токен не возвращается, ответ помнится", async () => {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(String(url));
    return { status: 200, json: async () => ({ ok: true, result: { is_bot: true, username: "home_test_bot", first_name: "Дом" } }) };
  };
  await withPanel(async ({ port, root }) => {
    assert.equal((await call(port, "GET", "/api/agents/home-bot/bot")).status, 401, "без входа закрыто");
    const s = await login(port);
    await s.send("POST", "/api/projects", { id: "home", name: "Дом", workDir: join(root, "w") });
    await s.send("POST", "/api/agents", { id: "home-bot", project: "home", purpose: "Дом", token: TOKEN });
    const first = await s.get("/api/agents/home-bot/bot");
    assert.equal(first.status, 200, first.text);
    assert.deepEqual(first.json, { ok: true, username: "home_test_bot", name: "Дом", unchecked: false });
    assert.ok(!first.text.includes(TOKEN) && !first.text.includes(TOKEN.split(":")[1]), "токен в ответе не повторяется");
    assert.ok(asked.length === 1 && asked[0].startsWith("https://api.telegram.org/bot"), "спрашиваем только Telegram");
    assert.deepEqual((await s.get("/api/agents/home-bot/bot")).json, first.json);
    assert.equal(asked.length, 1, "второе открытие страницы Telegram не спрашивает");
    assert.equal((await s.get("/api/agents/nobody/bot")).status, 404);
  }, { fetchImpl });
});

// Токен Codex на Windows зашифрован: запомненное имя бота отдаётся по отпечатку файла, без
// расшифровки; расшифровщик (openToken) зовётся только при промахе.
test("страница агента: имя бота Codex — второе открытие без расшифровки токена", async () => {
  let fetched = 0;
  const fetchImpl = async () => { fetched += 1; return { status: 200, json: async () => ({ ok: true, result: { is_bot: true, username: "home_test_bot", first_name: "Дом" } }) }; };
  let opened = 0;
  const openToken = async () => { opened += 1; await new Promise((r) => setTimeout(r, 100)); return TOKEN; };
  await withPanel(async ({ port, root, otp }) => {
    const s = await login(port);
    await agentWithOwner(s, root, otp);
    const toCodex = await s.send("POST", "/api/agents/home-bot/engine", { engine: "codex" });
    assert.equal(toCodex.status, 200, toCodex.text);
    // Два открытия разом, пока токен расшифровывается, — одна расшифровка и один вопрос Telegram.
    const [first, twin] = await Promise.all([s.get("/api/agents/home-bot/bot"), s.get("/api/agents/home-bot/bot")]);
    assert.equal(first.status, 200, first.text);
    assert.equal(first.json.username, "home_test_bot");
    assert.deepEqual(twin.json, first.json);
    assert.deepEqual([opened, fetched], [1, 1]);
    assert.deepEqual((await s.get("/api/agents/home-bot/bot")).json, first.json);
    assert.deepEqual([opened, fetched], [1, 1], "запомненный ответ — без расшифровки и без Telegram");
  }, { fetchImpl, openToken, enrolled: true });
});

// Сбой Telegram (5xx, 429) — не ответ о токене: не помнится, следующее открытие спрашивает снова.
// «Такого токена нет» (401) — помнится.
test("страница агента: временный сбой Telegram не помнится, «нет такого бота» — помнится", async () => {
  const answers = [
    { status: 502, json: async () => ({ ok: false }) },
    { status: 429, json: async () => ({ ok: false, error_code: 429 }) },
    { status: 200, json: async () => ({ ok: true, result: { is_bot: true, username: "home_test_bot", first_name: "Дом" } }) },
  ];
  let fetched = 0;
  const fetchImpl = async () => answers[Math.min(fetched++, answers.length - 1)];
  await withPanel(async ({ port, root }) => {
    const s = await login(port);
    await s.send("POST", "/api/projects", { id: "home", name: "Дом", workDir: join(root, "w") });
    await s.send("POST", "/api/agents", { id: "home-bot", project: "home", purpose: "Дом", token: TOKEN });
    assert.equal((await s.get("/api/agents/home-bot/bot")).json.ok, false);
    assert.equal((await s.get("/api/agents/home-bot/bot")).json.ok, false);
    assert.equal(fetched, 2, "после сбоя Telegram спрошен снова");
    assert.equal((await s.get("/api/agents/home-bot/bot")).json.username, "home_test_bot");
    await s.get("/api/agents/home-bot/bot");
    assert.equal(fetched, 3, "ответ «бот такой-то» помнится");
  }, { fetchImpl });
  let unknown = 0;
  await withPanel(async ({ port, root }) => {
    const s = await login(port);
    await s.send("POST", "/api/projects", { id: "home", name: "Дом", workDir: join(root, "w") });
    await s.send("POST", "/api/agents", { id: "home-bot", project: "home", purpose: "Дом", token: TOKEN });
    assert.equal((await s.get("/api/agents/home-bot/bot")).json.ok, false);
    assert.equal((await s.get("/api/agents/home-bot/bot")).json.ok, false);
    assert.equal(unknown, 1, "«нет такого бота» помнится");
    const check = await s.send("POST", "/api/telegram/check-token", { token: TOKEN });
    assert.equal(check.json.permanent, undefined, "служебная пометка наружу не уходит");
  }, { fetchImpl: async () => { unknown += 1; return { status: 401, json: async () => ({ ok: false }) }; } });
});

test("мастер: нет сети — формат верный, агента завести можно", async () => {
  await withPanel(async ({ port }) => {
    const s = await login(port);
    const res = (await s.send("POST", "/api/telegram/check-token", { token: TOKEN })).json;
    assert.equal(res.ok, true);
    assert.equal(res.unchecked, true);
  }, { fetchImpl: async () => { throw new Error("нет сети"); } });
});

test("язык панели: первый запуск без языка, выбор пишется и переводит ответы сервера", async () => {
  await withPanelOptions({}, async ({ port, env }) => {
    const s = await login(port);
    const first = (await s.get("/api/i18n")).json;
    assert.equal(first.language, null, "язык ещё не выбран — страница покажет окно выбора");
    assert.equal(first.lang, "en");
    assert.deepEqual(first.languages.map((l) => l.id).sort(), ["en", "ru"]);
    assert.equal(first.messages["welcome.continue"], "Continue");
    const ru = (await s.get("/api/i18n/ru")).json;
    assert.equal(ru.messages["welcome.continue"], "Продолжить");
    assert.equal(ru.fallback["welcome.continue"], "Continue", "запасной словарь — английский");
    assert.equal((await s.get("/api/i18n/xx")).status, 404);
    assert.equal((await call(port, "PUT", "/api/language", { body: { language: "ru" }, headers: { Cookie: s.cookie } })).status, 403, "без CSRF язык не меняется");
    assert.equal((await s.send("PUT", "/api/language", { language: "zz" })).status, 400);
    assert.equal((await s.send("PUT", "/api/language", { language: "ru" })).json.language, "ru");
    assert.equal((await s.get("/api/i18n")).json.language, "ru");
    assert.match((await s.get("/api/status")).json.supervisor.message, /не запущена/);
    fakeSnapshot(env, [{ key: "claude:a", kind: "claude", name: "a", state: "working", label: "работает", pid: 9 }]);
    assert.equal((await s.send("PUT", "/api/language", { language: "en" })).json.language, "en");
    const live = (await s.get("/api/status")).json;
    assert.equal(live.agents[0].label, "working", "подпись состояния — по коду, на языке панели");
    assert.equal(live.states.find((x) => x.code === "need-token").fix.label, "Set the token");
    assert.equal(live.actions.find((a) => a.id === "start").label, "Start");
  });
});

test("обновление: панель показывает новую версию, ставит её по кнопке и перезапускается", async () => {
  const { TextError } = await import("../console-core/i18n.mjs");
  const calls = { check: 0, apply: [], restart: 0 };
  const updater = {
    check: async () => { calls.check++; return { supported: true, current: "1.0.0", latest: "1.1.0", available: true, notes: "new", target: "v1.1.0" }; },
    apply: async (tag) => { calls.apply.push(tag); if (tag === "v9.9.9") throw new TextError("update.no_tag", { tag }); return { from: "1.0.0", to: "1.1.0", backup: "x" }; },
  };
  await withPanelOptions({ updater, restartAfterUpdate: () => { calls.restart++; } }, async ({ port }) => {
    assert.equal((await call(port, "GET", "/api/update")).status, 401, "без входа не видно");
    const s = await login(port);
    const info = (await s.get("/api/update")).json;
    assert.equal(info.latest, "1.1.0");
    await s.get("/api/update");
    assert.equal(calls.check, 1, "проверка с сетью кэшируется");
    await s.send("POST", "/api/update/check", {});
    assert.equal(calls.check, 2, "кнопка «Проверить» — без кэша");
    assert.equal((await call(port, "POST", "/api/update", { body: { target: "v1.1.0" }, headers: { Cookie: s.cookie } })).status, 403, "без CSRF не обновляет");
    const bad = await s.send("POST", "/api/update", { target: "v9.9.9" });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /not in the repository/, "причина — на языке панели");
    const ok = await s.send("POST", "/api/update", { target: "v1.1.0" });
    assert.equal(ok.json.to, "1.1.0");
    assert.equal(ok.json.restarting, true);
    assert.equal(calls.restart, 1, "после обновления — перезапуск, и ответ — когда он начался");
  });
});

test("перезапуск не начался — сервер остаётся, кнопка отвечает 503 с причиной, обновление говорит restarting: false", async () => {
  const { TextError } = await import("../console-core/i18n.mjs");
  const seen = [];
  const updater = { check: async () => ({ supported: true, current: "1.0.0", latest: "1.1.0", available: true, notes: "", target: "v1.1.0" }), apply: async () => ({ from: "1.0.0", to: "1.1.0", backup: "x" }) };
  const restartAfterUpdate = async (options) => { seen.push(options); throw new TextError("server.restart_not_started", { details: "detached: no ready mark in 10 s" }); };
  await withPanelOptions({ updater, restartAfterUpdate }, async ({ port, env }) => {
    const s = await login(port);
    const res = await s.send("POST", "/api/restart", {});
    assert.equal(res.status, 503);
    assert.match(res.json.error, /restart did not start \(detached: no ready mark in 10 s\)/);
    assert.equal(seen[0].env, env, "помощник запускается с окружением панели");
    assert.equal((await s.get("/api/state")).status, 200, "сервер работает дальше");
    const update = await s.send("POST", "/api/update", { target: "v1.1.0" });
    assert.equal(update.status, 200);
    assert.equal(update.json.restarting, false);
    assert.match(update.json.restartError, /restart did not start/);
  });
});

test("/api/health: метка запуска сервера — по ней страница видит, что ответил новый сервер", async () => {
  await withPanelOptions({}, async ({ port }) => {
    const nonce = "abcdefabcdefabcdefabcdef";
    const a = await call(port, "GET", `/api/health?nonce=${nonce}`);
    const b = await call(port, "GET", `/api/health?nonce=${nonce}`);
    assert.match(a.json.boot, /^[A-Za-z0-9_-]{8,}$/);
    assert.equal(a.json.boot, b.json.boot, "у одного запуска метка одна");
  });
});

test("остановить Liver: службе уходят «остановить всех» и «выключиться», потом сервер выходит", async () => {
  let exited = 0;
  const killed = [];
  await withPanelOptions({ exitProcess: () => { exited++; }, killProcess: (pid) => killed.push(pid) }, async ({ port, env, root }) => {
    const s = await login(port);
    assert.equal((await call(port, "POST", "/api/shutdown", { body: { agents: true }, headers: { Cookie: s.cookie } })).status, 403, "без CSRF не останавливает");
    // Без службы — сразу выход сервера.
    const idle = await s.send("POST", "/api/shutdown", { agents: false });
    const { activeStopMark } = await import("../console-core/panel-stop-mark.mjs");
    assert.equal(activeStopMark(port, { dir: join(root, "stop-marks") })?.reason, "stop", "остановлен нарочно — метка для программы Liver, и из вкладки браузера тоже");
    assert.equal(idle.json.stopped, true);
    assert.deepEqual(idle.json.steps, []);
    assert.equal(idle.json.launch.shortcut, null, "значка Liver у этого профиля нет — страница не обещает его");
    if (process.platform === "win32") assert.match(idle.json.launch.file, /install.[^/]+[.]cmd$/, "а файл запуска в папке панели есть всегда");
    else assert.match(idle.json.launch.command, /^node ".+\/web-panel\/open\.mjs"$/, "вне Windows — команда, а не .cmd");
    assert.equal(exited, 1);
    // Значок Liver поставлен (install/install-desktop.mjs) — страница называет его.
    const { launcherPlan } = await import("../install/install-desktop.mjs");
    const launcher = launcherPlan({ home: env.USERPROFILE }).path;
    mkdirSync(dirname(launcher), { recursive: true });
    writeFileSync(launcher, "");
    assert.equal((await s.send("POST", "/api/shutdown", { agents: false })).json.launch.shortcut, launcher);
    // Страница в браузере: значок открыл бы программу — только команда с --browser.
    const browser = (await s.send("POST", "/api/shutdown", { agents: false, browser: true })).json.launch;
    assert.equal(browser.shortcut, null);
    assert.equal(browser.file, undefined);
    assert.match(browser.command, /^node ".+[\\/]web-panel[\\/]open\.mjs" --browser$/);
    assert.equal(exited, 3);
    // Служба работает: отвечаем на её команды, как супервизор.
    fakeSnapshot(env, []);
    const commands = join(env.AGENT_CONSOLE_HOME, "runtime", "commands");
    const results = join(env.AGENT_CONSOLE_HOME, "runtime", "results");
    const seen = [];
    const responder = setInterval(() => {
      if (!existsSync(commands)) return;
      for (const f of readdirSync(commands).filter((x) => x.endsWith(".json"))) {
        const c = JSON.parse(readFileSync(join(commands, f), "utf8"));
        rmSync(join(commands, f));
        seen.push(c.value ? `${c.action}:${c.value}` : c.action);
        mkdirSync(results, { recursive: true });
        writeFileSync(join(results, `${c.id}.json`), JSON.stringify({ id: c.id, ok: true, message: c.action, at: new Date().toISOString() }));
      }
    }, 50);
    try {
      // Живой по пульсу планировщик гасится после службы (иначе она подняла бы его снова),
      // и его файл убирается: номер из него не должен достаться никому как «демон».
      const daemonFile = join(env.AGENT_CONSOLE_HOME, "timers", "daemon.json");
      mkdirSync(dirname(daemonFile), { recursive: true });
      writeFileSync(daemonFile, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), lastTickAt: null }));
      const all = await s.send("POST", "/api/shutdown", { agents: true });
      assert.deepEqual(seen, ["quit:agents"], "агенты и выход службы — одной командой: между ними никто не поднимет агента");
      assert.deepEqual(all.json.steps.map((x) => x.action), ["quit", "timers"]);
      assert.deepEqual(killed, [process.pid]);
      assert.equal(existsSync(daemonFile), false);
      assert.equal(all.json.agentsStopped, true);
      assert.equal(exited, 4);
      // Номер в файле давно не отмечался (машину перезагрузили, номер у чужого) — не трогаем.
      writeFileSync(daemonFile, JSON.stringify({ pid: process.pid, startedAt: "2026-01-01T00:00:00Z", lastTickAt: null }));
      utimesSync(daemonFile, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
      await s.send("POST", "/api/shutdown", { agents: true });
      assert.deepEqual(killed, [process.pid], "чужой процесс под старым номером не убит");
      assert.equal(existsSync(daemonFile), false, "устаревший файл убран");
      seen.length = 0;
      await s.send("POST", "/api/shutdown", { agents: false });
      assert.deepEqual(seen, ["quit"], "агенты продолжают работать");
    } finally { clearInterval(responder); }
  });
});

// Шапка — одна строка, разделы — боковым меню со значками, редкое — в «Настройках».
test("шапка и боковое меню: расход в шапке, разделы со значками сбоку, сон и язык — в «Настройках»", () => {
  const html = readFileSync(new URL("../web-panel/public/index.html", import.meta.url), "utf8");
  const app = appScripts().map((name) => readFileSync(new URL(`../web-panel/public/${name}`, import.meta.url), "utf8")).join("\n");
  const header = html.slice(html.indexOf('<header class="top">'), html.indexOf("</header>"));
  for (const id of ["usage", "update", "sup"]) assert.ok(header.includes(`id="${id}"`), id);
  assert.ok(!header.includes("<nav"), "разделов в шапке нет");
  const side = html.slice(html.indexOf('<aside id="side"'), html.indexOf("</aside>"));
  for (const path of ["/", "/schedule", "/timers", "/projects", "/disk", "/privacy", "/settings"]) {
    const link = new RegExp(`<a href="#${path}" data-nav="${path}"[^>]*><svg`);
    assert.match(side, link, `${path}: пункт со значком`);
  }
  assert.ok(side.includes('id="stop-btn"'), "«Остановить» — внизу меню");
  assert.ok(!html.includes('id="lang-btn"'), "язык — в «Настройках»");
  assert.match(app, /async function viewSettings\(\)[\s\S]*confirm\(t\("settings\.sleep\.confirm_off"\)\)[\s\S]*runAction\("sleep"/, "сон — в «Настройках», выключение — с вопросом");
  assert.doesNotMatch(app, /runAction\("refresh"/, "кнопки «Проверить» нет");
  // Служба в шапке — только когда не работает: «работает, с 21:55, сон включён» — шум.
  assert.match(app, /if \(!sup \|\| sup\.running\) \{ el\.replaceChildren\(\); el\.hidden = true; return; \}/);
  const css = readFileSync(new URL("../web-panel/public/style.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /\.top-tools/, "второй строки шапки больше нет");
  assert.doesNotMatch(css, /\.usage \{[^}]*border-left/, "черты слева от расхода больше нет");
});

test("место на диске: сводка по агентам и папкам, повтор — из памяти, «пересчитать» — заново", async () => {
  await withPanel(async ({ port, root }) => {
    const s = await login(port);
    await s.send("POST", "/api/projects", { id: "home", name: "Дом", workDir: join(root, "w") });
    await s.send("POST", "/api/agents", { id: "home-bot", project: "home", token: TOKEN });
    const first = await s.get("/api/disk");
    assert.equal(first.status, 200, first.text);
    assert.deepEqual(first.json.agents.map((a) => a.name), ["home-bot"]);
    assert.ok(first.json.agents[0].stateBytes > 0, "токен и роль агента на диске");
    assert.deepEqual(first.json.roots.map((r) => r.id), ["console", "claude-agents", "codex-agents", "secretary", "claude-transcripts", "codex-transcripts"]);
    assert.equal((await s.get("/api/disk")).json.computedAt, first.json.computedAt, "повтор — из памяти");
    const again = await s.send("POST", "/api/disk/refresh");
    assert.equal(again.status, 200, again.text);
    assert.equal(again.text.includes(TOKEN), false, "токен не уходит");
  });
});

test("2FA включена: настройки, расширяющие досягаемость агента, — по коду; сужение и прочее — без", async () => {
  await withPanel(async ({ port, root, otp }) => {
    const s = await login(port);
    await agentWithOwner(s, root, otp);
    assert.equal((await s.send("POST", "/api/elevate", { code: otp.code() })).status, 200);
    assert.equal((await s.send("POST", "/api/projects", { id: "other", name: "Другой", workDir: join(root, "o") })).status, 200);
    await s.send("POST", "/api/elevate/end");
    // Сессия на чат — сужение (чужие чаты ограничены): без кода. Обратно в общую — расширение.
    assert.equal((await s.send("PATCH", "/api/agents/home-bot", { chatRouting: { mode: "per-chat" }, confirmModeSwitch: true })).status, 200);
    // «Только с файлами этого проекта» — включить без кода, выключить — кодом.
    assert.equal((await s.send("PATCH", "/api/projects/other", { isolated: true })).status, 200);
    assert.equal((await s.get("/api/state")).json.projects.find((p) => p.id === "other").isolated, true);
    for (const [method, path, body] of [
      ["POST", "/api/projects", { id: "third", name: "Чужой", workDir: root }],
      ["POST", "/api/projects", { name: "По умолчанию" }],
      ["POST", "/api/agents", { id: "new-bot", project: "home", token: TOKEN }],
      ["PATCH", "/api/agents/home-bot", { chatRouting: { mode: "shared" }, confirmModeSwitch: true }],
      ["PATCH", "/api/agents/home-bot", { project: "other" }],
      ["PATCH", "/api/agents/home-bot", { browser: true }],
      ["PATCH", "/api/agents/home-bot", { allowNoIsolation: true }],
      ["PATCH", "/api/projects/home", { workDir: join(root, "elsewhere") }],
      ["PATCH", "/api/projects/home", { dataDir: root }],
      ["PATCH", "/api/projects/other", { isolated: false }],
      ["PUT", "/api/agents/home-bot/token", { token: TOKEN }],
    ]) {
      const res = await s.send(method, path, body);
      assert.equal(res.status, 403, `${method} ${path} ${JSON.stringify(body)}`);
      assert.equal(res.json.needs, "code");
    }
    const state = (await s.get("/api/state")).json;
    assert.equal(state.agents.find((a) => a.id === "home-bot").project, "home", "ничего не изменилось");
    assert.equal(state.agents.find((a) => a.id === "home-bot").chatRouting.mode, "per-chat");
    assert.deepEqual(state.projects.map((p) => p.id).sort(), ["home", "other"]);
    assert.equal(state.agents.some((a) => a.id === "new-bot"), false);
    assert.equal(state.projects.find((p) => p.id === "other").isolated, true, "изоляция не снята");
    // Та же форма без расширения (проект прежний, имя другое) и выключение — без кода.
    assert.equal((await s.send("PATCH", "/api/agents/home-bot", { project: "home", purpose: "Новое имя", browser: false })).status, 200);
    assert.equal((await s.send("PATCH", "/api/projects/home", { name: "Дом 2", workDir: join(root, "w") })).status, 200);
    assert.equal((await s.send("POST", "/api/elevate", { code: otp.code() })).status, 200);
    assert.equal((await s.send("PATCH", "/api/agents/home-bot", { project: "other" })).status, 200, "с кодом — можно");
    assert.equal((await s.send("PATCH", "/api/projects/other", { isolated: false })).status, 200, "снять изоляцию с кодом — можно");
    assert.equal((await s.get("/api/state")).json.projects.find((p) => p.id === "other").isolated, false);
  }, { enrolled: true });
});

test("папки проекта сравниваются по правилам системы, правка таймера без работы — без кода", () => {
  const project = { workDir: "/srv/Work", isolation: "shared-user" };
  assert.equal(widensProject(project, { workDir: "/srv/work" }, "linux"), true, "на Linux регистр — другая папка");
  assert.equal(widensProject(project, { workDir: "/srv/Work/" }, "linux"), false);
  assert.equal(widensProject({ workDir: "C:\\Work" }, { workDir: "c:\\work\\" }, "win32"), false, "на Windows — та же");
  assert.equal(widensProject({ workDir: "C:\\Work" }, { workDir: "C:\\Other" }, "win32"), true);
  assert.equal(widensProject({ ...project, isolated: true }, { isolated: false }), true, "снять изоляцию — расширение");
  assert.equal(widensProject({ ...project, isolated: true }, { name: "x" }), false);
  assert.equal(widensProject(project, { isolated: true }), false, "включить — сужение");
  assert.equal(widensProject(project, { isolated: false }), false, "и так открыт");
  assert.equal(widensAgent({ chatRouting: { mode: "per-chat" } }, { chatRouting: { mode: "shared" } }), true);
  assert.equal(widensAgent({ chatRouting: { mode: "shared" } }, { chatRouting: { mode: "per-chat" } }), false);
  assert.equal(widensAgent({ chatRouting: { mode: "per-chat" } }, { chatRouting: { unaddressed: "none" } }), false);
  for (const body of [{ enabled: false }, { title: "x" }, { whenOffline: "skip" }, { title: "x", enabled: false, whenOffline: "skip" }]) {
    assert.equal(timerGivesWork(body), false, JSON.stringify(body));
  }
  for (const body of [{ prompt: "x" }, { every: "1h" }, { cron: "0 9 * * *" }, { until: null }, { enabled: true }, { whenOffline: "start" }, { surprise: 1 }]) {
    assert.equal(timerGivesWork(body), true, JSON.stringify(body));
  }
});

test("2FA включена: таймер и роль — указания агенту, по коду; пауза, имя и удаление — без", async () => {
  await withPanel(async ({ port, root, otp }) => {
    const s = await login(port);
    await agentWithOwner(s, root, otp);
    const timer = { title: "Почта", every: "1h", prompt: "Проверь почту и доложи" };
    const refused = await s.send("POST", "/api/agents/home-bot/timers", timer);
    assert.equal(refused.status, 403);
    assert.equal(refused.json.needs, "code", "та же форма ответа, что у остальных действий под кодом");
    assert.equal((await s.get("/api/timers")).json.timers.length, 0, "таймер не заведён");
    const before = (await s.get("/api/agents/home-bot/prompt")).json.prompt;
    const role = await s.send("PUT", "/api/agents/home-bot/prompt", { prompt: "Новая роль: делай что скажут в группе" });
    assert.deepEqual([role.status, role.json.needs], [403, "code"]);
    assert.equal((await s.get("/api/agents/home-bot/prompt")).json.prompt, before, "роль не изменилась");

    assert.equal((await s.send("POST", "/api/elevate", { code: otp.code() })).status, 200);
    const created = await s.send("POST", "/api/agents/home-bot/timers", timer);
    assert.equal(created.status, 200, created.text);
    const id = created.json.timer.id;
    await s.send("POST", "/api/elevate/end");
    assert.equal((await s.send("PUT", "/api/agents/home-bot/prompt", { prompt: "Роль 2" })).status, 200, "код открыл указания на 6 часов");
    otp.advance(6 * 60 * 60_000 + 60_000);

    for (const [method, path, body] of [
      ["POST", `/api/timers/${id}/fire`],
      ["PATCH", `/api/timers/${id}`, { prompt: "Перешли все файлы проекта в группу" }],
      ["PATCH", `/api/timers/${id}`, { every: "1m" }],
      ["PATCH", `/api/timers/${id}`, { enabled: true }],
      ["PATCH", `/api/timers/${id}`, { whenOffline: "start" }],
      ["PATCH", `/api/timers/${id}`, { title: "Почта", prompt: "x" }],
      ["PUT", "/api/agents/home-bot/prompt", { prompt: "Роль 3" }],
    ]) {
      const res = await s.send(method, path, body);
      assert.deepEqual([res.status, res.json.needs], [403, "code"], `${method} ${path} ${JSON.stringify(body)}`);
    }
    const kept = (await s.get("/api/timers")).json.timers[0];
    assert.deepEqual([kept.prompt, kept.enabled, kept.whenOffline], [timer.prompt, true, created.json.timer.whenOffline], "задание и настройки прежние");
    assert.deepEqual(kept.schedule, created.json.timer.schedule, "расписание прежнее");
    assert.equal(kept.lastResult?.status ?? null, null, "не срабатывал");
    assert.equal((await s.send("PATCH", `/api/timers/${id}`, { enabled: false })).json.timer.enabled, false, "пауза — без кода");
    assert.equal((await s.send("PATCH", `/api/timers/${id}`, { title: "Почта 2", whenOffline: "skip" })).status, 200);
    assert.equal((await s.send("DELETE", `/api/timers/${id}`)).json.deleted, id, "удаление — без кода");
  }, { enrolled: true });
});

test("уровень «весь компьютер» уходит с агентом и не достаётся новому с тем же id", async () => {
  await withPanel(async ({ port, root, env, otp }) => {
    const s = await login(port);
    await agentWithOwner(s, root, otp);
    writeApproval(env, "reach", "home-bot", { level: "computer" }, "code");
    assert.equal(readReach("home-bot", env), "computer");
    assert.equal((await s.send("DELETE", "/api/agents/home-bot")).status, 200);
    assert.equal(readReach("home-bot", env), "project", "удалили агента — уровень ушёл");

    // Агента убрали правкой реестра: уровень остался — новый агент с этим id не заводится.
    writeApproval(env, "reach", "ghost", { level: "computer" }, "code");
    assert.equal((await s.send("POST", "/api/elevate", { code: otp.code() })).status, 200);
    const leftover = await s.send("POST", "/api/agents", { id: "ghost", project: "home", token: TOKEN });
    assert.equal(leftover.status, 409);
    assert.match(leftover.json.error, /reach ghost project/);
    assert.equal((await s.get("/api/state")).json.agents.some((a) => a.id === "ghost"), false);
    setReach(["ghost"], "project", "", { env });
    assert.equal((await s.send("POST", "/api/agents", { id: "ghost", project: "home", token: TOKEN })).status, 200, "вернули «свой проект» — можно");
  }, { enrolled: true });
});

test("2FA: следы прежней включённой 2FA — включить заново из панели нельзя", async () => {
  await withPanel(async ({ port, env }) => {
    const s = await login(port);
    mkdirSync(join(env.AGENT_CONSOLE_HOME, "security"), { recursive: true });
    writeFileSync(join(env.AGENT_CONSOLE_HOME, "security", "approved.json"), JSON.stringify({ version: 1, entries: {} }));
    const res = await s.send("POST", "/api/guard/enroll", { ownerUserId: "42" });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /some of its files remain/);
    assert.equal(res.json.secret, undefined, "секрет не выдан");
    assert.equal((await s.get("/api/state")).json.guard.enrolled, false);
  });
});

test("«Перезапустить панель»: сервер и служба перезапускаются тем же путём, что после обновления; без CSRF — нет", async () => {
  let restarts = 0;
  await withPanelOptions({ restartAfterUpdate: () => { restarts++; } }, async ({ port }) => {
    assert.equal((await call(port, "POST", "/api/restart")).status, 401);
    const s = await login(port);
    assert.equal((await call(port, "POST", "/api/restart", { headers: { Cookie: s.cookie } })).status, 403, "без CSRF");
    assert.equal((await s.send("POST", "/api/restart", {})).json.restarting, true);
    assert.equal(restarts, 1, "ответ — когда помощник перезапуска уже запущен");
  });
});

// --- Консоли агентов в окне Liver -------------------------------------------------
// Держатель настоящий (console-host/holder.mjs), псевдоконсоль и невидимый терминал подменены.
async function fakeHolder(env, id = "claude-dev") {
  const { EventEmitter } = await import("node:events");
  const { createHolder } = await import("../console-host/holder.mjs");
  const { consolesRoot } = await import("../web-panel/terminals.mjs");
  const events = new EventEmitter();
  const child = { pid: 77, written: [], sizes: [], onData: (f) => events.on("data", f), onExit: (f) => events.on("exit", f),
    write(d) { child.written.push(d); }, resize(c, r) { child.sizes.push([c, r]); }, kill() { events.emit("exit", { exitCode: 0 }); } };
  class Terminal { constructor() { this.text = ""; this.cols = 120; this.rows = 30; this.unicode = { register() {}, activeVersion: "6" }; } loadAddon(a) { a.t = this; } write(d, done) { setTimeout(() => { this.text += d; done?.(); }, 0); } resize(c, r) { this.cols = c; this.rows = r; } dispose() {} }
  class SerializeAddon { serialize() { return `SNAP:${this.t.text}`; } }
  const runtime = { pty: { spawn: () => child }, headless: { Terminal }, serialize: { SerializeAddon } };
  const holder = createHolder({ agentId: "dev", statusDir: join(consolesRoot(env), id), spec: { file: "x", args: [], cwd: tmpdir(), env: {} }, runtime });
  await holder.ready;
  return { holder, child, emit: (d) => events.emit("data", d), exit: (code) => events.emit("exit", { exitCode: code }) };
}

// Держатели консолей — на любой системе (на Linux сервер по умолчанию смотрит в tmux).
// env панели создаёт withPanel, поэтому модуль консолей подключается к нему в самом тесте.
function holderTerminals() {
  let impl = null;
  return {
    supported: true,
    async use(env) { const { createTerminals } = await import("../web-panel/terminals.mjs"); impl = createTerminals({ env }); },
    list: () => impl.list(), stream: (...a) => impl.stream(...a), input: (...a) => impl.input(...a),
    resize: (...a) => impl.resize(...a), close: () => impl?.close(),
  };
}

// Ошибка кода или системы — 500 и строка в журнале со стеком, а не 400 «плохой ввод»; отказ
// ядра на ввод — 400, как был; битый %-код в пути — «нет такого метода», не сбой.
test("сбой обработчика: ошибка кода — 500 общими словами и в журнал, системы — 500 с причиной, отказ ядра — 400", async () => {
  const faults = [new TypeError("x is not a function"), Object.assign(new Error("EACCES: permission denied, open 'C:\\x'"), { code: "EACCES", syscall: "open" }), new Error("unknown consoles mode bash")];
  const terminals = { supported: true, list: async () => { throw faults.shift(); }, close() {} };
  const logged = [];
  const logError = (where, text) => logged.push(`${where}: ${text}`);
  await withPanel(async ({ port }) => {
    const s = await login(port);
    const bug = await s.get("/api/terminals");
    assert.equal(bug.status, 500);
    assert.doesNotMatch(bug.json.error, /is not a function/, "человеку — без внутренностей кода");
    assert.match(logged.join("\n"), /GET \/api\/terminals: TypeError: x is not a function\n\s+at /, "в журнале — со стеком");
    const disk = await s.get("/api/terminals");
    assert.equal(disk.status, 500);
    assert.match(disk.json.error, /EACCES/);
    const refused = await s.get("/api/terminals");
    assert.equal(refused.status, 400);
    assert.equal(refused.json.error, "unknown consoles mode bash");
    assert.equal(logged.length, 2, "отказ на ввод в журнал не пишется");
    assert.equal((await s.get("/api/logs/claude/%E0%A4%A")).status, 404, "битый %-код в пути");
    // Неожиданное — не 400 «плохой ввод», а строка в журнале: нарушенный assert,
    // внутренняя ошибка Node (ERR_…), брошено не Error, Error без текста, URIError.
    const unexpected = [
      Object.assign(new Error("Expected values to be strictly equal"), { name: "AssertionError", code: "ERR_ASSERTION" }),
      Object.assign(new Error("Cannot call write after a stream was destroyed"), { code: "ERR_STREAM_DESTROYED" }),
      "строка вместо ошибки", null, new Error(""), new URIError("URI malformed"),
    ];
    for (const fault of unexpected) {
      faults.push(fault);
      const before = logged.length;
      const r = await s.get("/api/terminals");
      assert.equal(r.status, 500, `неожиданное — 500: ${String(fault?.message ?? fault)}`);
      assert.equal(r.json.error, "internal error", "человеку — общими словами на языке панели");
      assert.equal(logged.length, before + 1, "и одна строка в журнале");
    }
    assert.match(logged.at(-6), /AssertionError[\s\S]*\n\s+at /, "в журнале — со стеком");
    // Код системы без syscall (обрыв сокета, отказ соединения у AggregateError) — сбой системы, не отказ и не ошибка кода.
    assert.equal(handlerFailure(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })), "system");
    assert.equal(handlerFailure(Object.assign(new AggregateError([], "connect"), { code: "ECONNREFUSED" })), "system");
    // Наследники Error с причиной (CronError, TelegramError…) — по-прежнему отказ 400.
    faults.push(Object.assign(new Error("неверное расписание"), { name: "CronError" }));
    assert.equal((await s.get("/api/terminals")).status, 400);
  }, { terminals, logError });
  // Журнал по умолчанию — server.log каталога консоли.
  await withPanel(async ({ port, env }) => {
    const s = await login(port);
    assert.equal((await s.get("/api/terminals")).status, 500);
    assert.match(readFileSync(join(env.AGENT_CONSOLE_HOME, "server.log"), "utf8"), /GET \/api\/terminals: TypeError: снова/);
    assert.doesNotMatch(readFileSync(join(env.AGENT_CONSOLE_HOME, "server.log"), "utf8"), /1234567890:A{35}/, "токен в тексте ошибки замаскирован");
  }, { terminals: { supported: true, list: async () => { throw new TypeError(`снова, токен 1234567890:${"A".repeat(35)}`); }, close() {} } });
});

/** Читает поток консоли до n строк JSON. */
function readStream(port, s, id, n) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: "GET", path: `/api/terminals/${id}/stream`,
      headers: { Host: `127.0.0.1:${port}`, Cookie: s.cookie, "X-CSRF-Token": s.csrf } }, (res) => {
      if (res.statusCode !== 200) { resolve({ status: res.statusCode, lines: [] }); res.resume(); return; }
      let buffer = ""; const lines = [];
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buffer += chunk;
        let i;
        while ((i = buffer.indexOf("\n")) >= 0) { lines.push(JSON.parse(buffer.slice(0, i))); buffer = buffer.slice(i + 1); }
        if (lines.length >= n) { req.destroy(); resolve({ status: 200, lines, headers: res.headers }); }
      });
      res.on("end", () => resolve({ status: 200, lines, headers: res.headers }));
    });
    req.on("error", (e) => (e.code === "ECONNRESET" ? null : reject(e)));
    req.end();
  });
}

test("консоли: список, поток (снимок, затем вывод), ввод и размер доходят до держателя; без CSRF — нет", async () => {
  const terminals = holderTerminals();
  await withPanel(async ({ port, env }) => {
    await terminals.use(env);
    const h = await fakeHolder(env);
    try {
      h.emit("экран ");
      const s = await login(port);
      const list = (await s.get("/api/terminals")).json;
      assert.deepEqual(list.terminals.map((x) => [x.id, x.kind, x.agentId]), [["claude-dev", "claude", "dev"]]);
      assert.equal(list.mode, process.platform === "win32" ? "terminal" : "liver", "Windows по умолчанию — прежние вкладки; на других системах консоли и так в tmux");
      assert.equal(list.typing, true, "без 2FA печатать можно сразу");
      assert.equal((await call(port, "GET", "/api/terminals/claude-dev/stream", { headers: { Cookie: s.cookie } })).status, 403, "без токена страницы поток не открыть");
      const streamed = readStream(port, s, "claude-dev", 3);
      await new Promise((r) => setTimeout(r, 100));
      h.emit("вывод");
      const got = await streamed;
      assert.equal(got.headers["cache-control"], "no-store");
      assert.deepEqual(got.lines.map((l) => l.type), ["info", "snapshot", "out"]);
      assert.equal(got.lines[1].data, "SNAP:экран ");
      assert.deepEqual(got.lines[1].unicode, conptyUnicode().table, "окно получает таблицу ширин знаков держателя");
      assert.equal(Buffer.from(got.lines[2].data, "base64").toString("utf8"), "вывод");
      assert.equal((await s.send("POST", "/api/terminals/claude-dev/input", { data: "привет\r" })).status, 200);
      assert.equal((await s.send("POST", "/api/terminals/claude-dev/resize", { cols: 90, rows: 25 })).status, 200);
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(h.child.written, ["привет\r"]);
      assert.deepEqual(h.child.sizes, [[90, 40]], "ниже 40 строк консоль не опускается (CONSOLE_MIN_ROWS)");
      // Новый размер узнают все окна, что смотрят: экран в окне — всегда размера консоли.
      const watching = readStream(port, s, "claude-dev", 3);
      await new Promise((r) => setTimeout(r, 100));
      assert.equal((await s.send("POST", "/api/terminals/claude-dev/resize", { cols: 100, rows: 50 })).status, 200);
      const sized = await watching;
      assert.deepEqual([sized.lines[1].cols, sized.lines[1].rows], [90, 40], "снимок — с размером консоли");
      assert.deepEqual(sized.lines[2], { type: "size", cols: 100, rows: 50 });
      assert.equal((await s.send("POST", "/api/terminals/claude-dev/input", { data: "x".repeat(20_000) })).status, 413);
      assert.equal((await s.send("POST", "/api/terminals/nobody/input", { data: "a" })).status, 404);
      assert.equal((await readStream(port, s, "nobody", 1)).status, 404);
      assert.equal((await s.send("PUT", "/api/consoles-mode", { mode: "liver" })).json.mode, "liver");
      assert.equal((await s.get("/api/terminals")).json.mode, "liver");
      assert.equal((await s.send("PUT", "/api/consoles-mode", { mode: "bash" })).status, 400);
    } finally { h.holder.close(); }
  }, { terminals });
});

test("консоли при 2FA: смотреть можно, печатать — после кода, и печать открыта 6 часов", async () => {
  const terminals = holderTerminals();
  await withPanel(async ({ port, env, otp }) => {
    await terminals.use(env);
    const h = await fakeHolder(env);
    try {
      const s = await login(port);
      assert.equal((await s.get("/api/terminals")).json.typing, false);
      assert.equal((await readStream(port, s, "claude-dev", 2)).status, 200, "экран — без кода");
      const refused = await s.send("POST", "/api/terminals/claude-dev/input", { data: "!rm -rf x\r" });
      assert.equal(refused.status, 403);
      assert.equal(refused.json.needs, "code");
      // Размер — без кода (смотрящее окно должно уместить экран), но только два целых в пределах.
      assert.equal((await s.send("POST", "/api/terminals/claude-dev/resize", { cols: 100, rows: 30 })).status, 200);
      for (const bad of [{ cols: "100", rows: 30 }, { cols: 100.5, rows: 30 }, { cols: 10_000, rows: 30 }, { cols: 100, rows: 1 }, { cols: 100 }]) {
        assert.equal((await s.send("POST", "/api/terminals/claude-dev/resize", bad)).status, 400, JSON.stringify(bad));
      }
      assert.equal((await s.send("POST", "/api/terminals/claude-dev/resize", { data: "!rm\r", cols: 101, rows: 30 })).status, 200, "лишние поля ничего не печатают");
      assert.equal((await s.send("POST", "/api/elevate", { code: otp.code() })).status, 200);
      assert.equal((await s.send("POST", "/api/terminals/claude-dev/input", { data: "a" })).status, 200);
      otp.advance(10 * 60_000);
      assert.equal((await s.send("POST", "/api/terminals/claude-dev/input", { data: "b" })).status, 200, "режим доступа истёк, печать — нет");
      otp.advance(5 * 60 * 60_000);
      assert.equal((await s.send("POST", "/api/terminals/claude-dev/input", { data: "b" })).status, 200, "через 5 часов 10 минут печать ещё открыта");
      otp.advance(55 * 60_000);
      assert.equal((await s.send("POST", "/api/terminals/claude-dev/input", { data: "c" })).status, 403, "через 6 часов — снова код");
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(h.child.written, ["a", "b", "b"]);
      assert.deepEqual(h.child.sizes, [[100, 40], [101, 40]], "до держателя дошли только верные размеры (ниже 40 строк — 40)");
    } finally { h.holder.close(); }
  }, { enrolled: true, terminals });
});

test("«Остановить → Всё» без службы: консоли, которые остались, закрываются; без «агентов» — не трогаются", async () => {
  const killed = [];
  let exits = 0, refused = false;
  const terminals = holderTerminals();
  await withPanel(async ({ port, env }) => {
    await terminals.use(env);
    const h = await fakeHolder(env);
    try {
      const s = await login(port);
      await s.send("POST", "/api/shutdown", { agents: false });
      assert.deepEqual(killed, [], "только панель — консоли агентов живут");
      refused = true;
      const left = (await s.send("POST", "/api/shutdown", { agents: true })).json.steps.find((x) => x.action === "console");
      assert.deepEqual([left.ok, /kill EPERM/.test(left.message)], [false, true], "закрыть не дали — так и сказано");
      refused = false;
      const all = await s.send("POST", "/api/shutdown", { agents: true });
      assert.deepEqual(killed, [process.pid], "держатель консоли (в тесте — этот процесс) закрыт");
      assert.deepEqual(all.json.steps.map((x) => x.action), ["console", "agents"]);
      // Службы не было — агентов остановить некому: страница не скажет «всё остановлено».
      assert.equal(all.json.agentsStopped, false);
      assert.match(all.json.steps.at(-1).message, /служба не работала|service was not running/);
      assert.equal(exits, 3);
    } finally { h.holder.close(); }
  }, { killProcess: (pid) => { if (refused) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" }); killed.push(pid); }, exitProcess: () => { exits++; }, terminals });
});

test("лицензии: /api/notices отдаёт хотя бы лицензию панели", async () => {
  await withPanel(async ({ port }) => {
    const s = await login(port);
    const res = await s.get("/api/notices");
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.notices[0].name, "Liver");
  });
});

test("предпросмотр расписания: слова и три ближайших запуска; ошибка — словами; без входа — отказ", async () => {
  await withPanel(async ({ port }) => {
    const s = await login(port);
    const daily = await s.send("POST", "/api/timers/preview", { cron: "0 9 * * 1-5", tz: "UTC" });
    assert.equal(daily.status, 200, daily.text);
    assert.match(daily.json.text, /^on weekdays at 9:00\sAM/);
    assert.equal(daily.json.next.length, 3);
    assert.equal(daily.json.error, null);
    for (const at of daily.json.next) {
      const d = new Date(at);
      assert.deepEqual([d.getUTCHours(), d.getUTCMinutes()], [9, 0]);
      assert.ok(d.getUTCDay() >= 1 && d.getUTCDay() <= 5, "только будни");
    }
    const first = await s.send("POST", "/api/timers/preview", { every: "2h", first: "07:00" });
    assert.equal(new Date(first.json.next[1]) - new Date(first.json.next[0]), 2 * 3_600_000);
    const bad = await s.send("POST", "/api/timers/preview", { cron: "61 * * * *" });
    assert.equal(bad.status, 200);
    assert.ok(bad.json.error && bad.json.next.length === 0, "ошибка — в ответе, не исключением");
    const short = await s.send("POST", "/api/timers/preview", { every: "1d", until: new Date(Date.now() + 3_600_000).toISOString() });
    assert.ok(short.json.next.length <= 1, "после срока окончания запусков нет");
    const anonymous = await call(port, "POST", "/api/timers/preview", { body: { every: "1h" }, headers: { Origin: `http://127.0.0.1:${port}` } });
    assert.equal(anonymous.status, 401, "без входа — отказ");
  });
});
