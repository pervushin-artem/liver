// Корень отправки, подменённый ссылкой: ни роутер, ни мост Codex не отправят то, куда она
// ведёт. Найдено независимой проверкой 30.11.2026 и воспроизведено: realpath подменённого
// корня сам объявлял разрешённой папку с токеном. Ссылки ВНУТРИ корня —
// test-outbound-file-snapshot.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import { createOutboundFileSnapshotter, fixedRoot, snapshotOutboundFile } from "../console-core/outbound-file-snapshot.mjs";
import { bridgeSource } from "./helpers/bridge-source.mjs";
import { routerSource } from "./helpers/router-source.mjs";

async function withWorld(run) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "roots-")));
  const at = (...parts) => join(root, ...parts);
  const secret = at("owner", "state", "bot");
  // Секрет лежит и под теми именами, которые получатся при подмене папок выше.
  for (const tail of ["", "dm-1", "agent/dm-1", "outbox", "state/outbox"]) {
    mkdirSync(join(secret, ...tail.split("/")), { recursive: true });
    writeFileSync(join(secret, ...tail.split("/"), "f.txt"), "SECRET");
  }
  try { await run({ at, secret }); } finally { removeTestDir(root); }
}

/** Заменить папку ссылкой (на Windows — junction, прав не требует). */
function relink(dir, target) {
  renameSync(dir, `${dir}-old`);
  symlinkSync(target, dir, "junction");
}

const ROOTS = {
  "папка чата в песочнице": { base: [], path: ["box", "agent", "dm-1"] },
  "outbox чата": { base: ["claude", "bot"], path: ["claude", "bot", "chats", "dm-1", "outbox"] },
  "outbox Codex": { base: ["codex", "cx"], path: ["codex", "cx", "state", "outbox"] },
};

test("подменён корень или любая папка между основой и корнем — отказ; без подмены файл уходит", async () => {
  for (const [name, spec] of Object.entries(ROOTS)) {
    const depth = spec.path.length - spec.base.length;
    for (let level = 0; level < depth; level++) {
      await withWorld(async ({ at, secret }) => {
        const root = { base: at(...spec.base), path: at(...spec.path) };
        mkdirSync(root.path, { recursive: true });
        const file = join(root.path, "f.txt");
        writeFileSync(file, "свой");
        assert.equal((await snapshotOutboundFile(file, { allowedRoots: [root] })).bytes.toString(), "свой", name);
        let swapped = root.path;
        for (let i = 0; i < level; i++) swapped = dirname(swapped);
        // Цель ссылки — такая, чтобы тот же путь вёл к существующему секрету.
        const tail = relative(swapped, root.path);
        mkdirSync(join(secret, tail), { recursive: true });
        writeFileSync(join(secret, tail, "f.txt"), "SECRET");
        relink(swapped, secret);
        assert.equal(readFileSync(file, "utf8"), "SECRET", "подмена действительно ведёт к секрету");
        await assert.rejects(snapshotOutboundFile(file, { allowedRoots: [root] }), /за пределы|не является каталогом/, `${name}, уровень ${level}`);
        // Негатив-контроль: прежний вид корня (строка) этот секрет отдавал.
        assert.equal((await snapshotOutboundFile(file, { allowedRoots: [root.path] })).bytes.toString(), "SECRET");
      });
    }
  }
});

test("подмена между проверкой и открытием — отказ", async () => {
  await withWorld(async ({ at, secret }) => {
    const root = { base: at("codex"), path: at("codex", "state", "outbox") };
    mkdirSync(root.path, { recursive: true });
    writeFileSync(join(root.path, "f.txt"), "свой");
    const snapshot = createOutboundFileSnapshotter({ openFile: async (...args) => { relink(root.path, secret); return open(...args); } });
    await assert.rejects(snapshot(join(root.path, "f.txt"), { allowedRoots: [root] }));
  });
});

test("основа сама может быть ссылкой хозяина; корень вне основы — ошибка", async () => {
  await withWorld(async ({ at }) => {
    mkdirSync(at("real", "state", "outbox"), { recursive: true });
    writeFileSync(at("real", "state", "outbox", "f.txt"), "свой");
    symlinkSync(at("real"), at("link"), "junction");
    const root = { base: at("link"), path: at("link", "state", "outbox") };
    assert.equal((await snapshotOutboundFile(join(root.path, "f.txt"), { allowedRoots: [root] })).bytes.toString(), "свой");
    for (const bad of [{ base: at("a"), path: at("b") }, { base: at("a"), path: at("a", "..", "b") }]) {
      assert.throws(() => fixedRoot(bad, bad.base), /вне своей основы/);
      await assert.rejects(snapshotOutboundFile(join(bad.path, "f"), { allowedRoots: [bad] }));
    }
    for (const bad of [null, {}, { base: "x", path: at("a") }]) await assert.rejects(snapshotOutboundFile(at("a", "f"), { allowedRoots: [bad] }), /абсолютный путь/);
  });
});

test("ссылка на сетевой путь — отказ до realpath; локальные ссылки и junction раскрываются", async () => {
  const { assertNoNetworkLinks, createOutboundFileSnapshotter, isNetworkTarget } = await import("../console-core/outbound-file-snapshot.mjs");
  for (const target of ["\\\\host\\share", "//host/share", "\\\\?\\UNC\\host\\s", "\\??\\UNC\\host\\s", "\\\\.\\pipe\\x"]) assert.equal(isNetworkTarget(target), true, target);
  for (const target of ["C:\\x", "\\\\?\\C:\\x", "\\\\.\\D:\\x", "/home/u", "..\\up", "rel"]) assert.equal(isNetworkTarget(target), false, target);

  // Подменная файловая система: realpath по сетевой ссылке не должен вызываться вовсе.
  const root = resolve(tmpdir(), "fake-root");
  const links = new Map([[join(root, "out", "a"), join(root, "out", "b")], [join(root, "out", "b"), "\\\\host\\share"], [join(root, "out", "loop"), join(root, "out", "loop")]]);
  const fake = {
    lstatPath: async (p) => ({ isSymbolicLink: () => links.has(resolve(p)) }),
    readlinkPath: async (p) => links.get(resolve(p)),
  };
  await assert.rejects(assertNoNetworkLinks(join(root, "out", "a", "f.txt"), fake), /сетевой/);
  await assert.rejects(assertNoNetworkLinks(join(root, "out", "loop", "f.txt"), fake), /слишком много ссылок/);
  await assertNoNetworkLinks(join(root, "out", "plain", "f.txt"), fake);
  let realpathCalls = 0;
  const snapshot = createOutboundFileSnapshotter({ ...fake, realpathFile: async (p) => { realpathCalls++; return p; }, statPath: async () => ({ isDirectory: () => true }) });
  await assert.rejects(snapshot(join(root, "out", "a", "f.txt"), { allowedRoots: [join(root, "out")] }), /сетевой/);
  assert.equal(realpathCalls, 1, "только корень, не файл");

  // Настоящая система: junction (Windows) или ссылка (Linux, macOS) на свою папку — как раньше.
  await withWorld(async ({ at }) => {
    mkdirSync(at("real"), { recursive: true });
    writeFileSync(at("real", "f.txt"), "свой");
    symlinkSync(at("real"), at("link"), "junction");
    await assertNoNetworkLinks(at("link", "f.txt"));
    assert.equal((await snapshotOutboundFile(at("link", "f.txt"), { allowedRoots: [at()] })).bytes.toString(), "свой");
  });
});

test("именованный канал вместо файла — отказ, а не зависание", { skip: process.platform === "win32" && "только Linux и macOS", timeout: 10_000 }, async () => {
  await withWorld(async ({ at }) => {
    const root = { base: at(), path: at("outbox") };
    mkdirSync(root.path);
    assert.equal(spawnSync("mkfifo", [join(root.path, "f")], { windowsHide: true }).status, 0);
    await assert.rejects(snapshotOutboundFile(join(root.path, "f"), { allowedRoots: [root] }), /не обычный файл/);
  });
});

test("роутер и мост: папки, в которые пишут агенты, — только от основы; папки песочницы нет в исключениях и --add-dir", () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const router = routerSource;
  assert.match(router, /const own = \[p\.inbox, p\.outbox, p\.memory\]\.map\(\(path\) => \(\{ base: stateDir, path \}\)\);/);
  assert.match(router, /snapshotAgentFile\(file, \{\s*own,/, "свои папки — общему правилу как own");
  // Общее правило (ядро): свои папки — от основы, настоящий путь основы — в процессе (fs.promises.realpath).
  const shared = read("console-core/agent-outbound-file.mjs");
  assert.match(shared, /own\.map\(async \(root\) => fixedRoot\(root, await realOf\(root\.base\)\)\)/);
  assert.match(shared, /import \{ realpath \} from "node:fs\/promises";/);
  const addDirs = /const addDirs = [^\n]*/.exec(router)[0];
  assert.doesNotMatch(addDirs, /sandbox/i);
  const bridge = bridgeSource;
  const validate = bridge.slice(bridge.indexOf("async function validateOutboundFile"), bridge.indexOf("async function sendFile"));
  assert.match(validate, /generated: currentThreadId \? \{ base: dirname\(generatedImagesRoot\)/);
  const send = read("codex-bridge/agent-send-file.mjs");
  assert.match(send, /\[outboxDir, imagesDir\]\.map\(\(path\) => \(\{ base: dirname\(stateDir\), path \}\)\)/);
  assert.match(send, /snapshotOutbound\(requestedPath, \{\s*own,/);
});
