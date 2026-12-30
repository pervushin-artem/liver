// Единственность процесса на Linux и macOS (на Windows — именованный канал,
// bridge-instance-lease.mjs). Владение — слушающий Unix-сокет: умер процесс, хоть
// от SIGKILL, — ядро перестаёт принимать соединения. Файл сокета при этом остаётся,
// и отличить живой от брошенного можно только попыткой соединиться.
//
// Одно общее имя сокета небезопасно: двое видят брошенный файл, первый удаляет его
// и занимает имя, второй удаляет уже ЖИВОЙ сокет первого — работают оба, и
// Telegram отвечает им 409. Поэтому имя у каждого своё, а порядок строгий:
//   1. слушать на временном имени;
//   2. переименовать в видимое — видимый сокет всегда уже слушает, значит отказ
//      соединения бывает только у мёртвого, и удалять такой файл безопасно;
//   3. обойти все остальные сокеты того же владения; есть живой — уступить.
// Кто появился вторым, обходит каталог после появления первого и видит его: двух
// владельцев быть не может. Одновременно могут уступить оба — тогда повтор со
// случайной паузой. Непонятный ответ считается живым: лучше не подняться.
//
// Каталог — из базы пользователей (userInfo), а не из $HOME или $XDG_RUNTIME_DIR:
// они разные в сеансе, cron и ssh, и копии искали бы друг друга в разных местах.

import { randomBytes } from "node:crypto";
import { readdir, rename, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// sun_path: 104 байта на macOS, 108 на Linux, вместе с завершающим нулём.
const MAX_SOCKET_PATH = 103;
const ATTEMPTS = 5;
const PROBE_MS = 2000;

export function defaultRunDir() {
  return join(userInfo().homedir, ".agent-console", "run");
}

/** true — там слушают (или непонятно); false — сокет точно мёртв. */
export function probeSocket(path, timeoutMs = PROBE_MS) {
  return new Promise((done) => {
    const socket = createConnection(path);
    const finish = (alive) => { clearTimeout(timer); socket.destroy(); done(alive); };
    const timer = setTimeout(() => finish(true), timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("error", (error) => finish(!["ECONNREFUSED", "ENOENT"].includes(error.code)));
  });
}

function listen(server, path) {
  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(path, () => { server.removeListener("error", fail); done(); });
  });
}

function close(server) {
  return new Promise((done) => server.close(() => done()));
}

async function tryAcquire(digest, runDir, probe) {
  const id = randomBytes(4).toString("hex");
  const name = `${digest}.${id}`;
  const visible = join(runDir, name);
  const hidden = join(runDir, `t-${id}`);
  for (const path of [visible, hidden]) {
    if (Buffer.byteLength(path) > MAX_SOCKET_PATH) throw new Error(`слишком длинный путь сокета (${Buffer.byteLength(path)} байт, предел ${MAX_SOCKET_PATH}): ${path}`);
  }

  const server = createServer((socket) => socket.destroy());
  const release = async () => {
    await close(server);
    await rm(visible, { force: true });
    await rm(hidden, { force: true });
  };
  try {
    await listen(server, hidden);
    await rename(hidden, visible);
    for (const other of await readdir(runDir)) {
      if (other === name || !other.startsWith(`${digest}.`)) continue;
      const path = join(runDir, other);
      if (await probe(path)) { await release(); return null; }
      await rm(path, { force: true });
    }
  } catch (error) {
    await release();
    throw error;
  }
  return { path: visible, release };
}

/** Владение или null, если им уже владеет живой процесс. runDir должен быть закрыт (0700). */
export async function acquirePosixLease(digest, { runDir = defaultRunDir(), probe = probeSocket } = {}) {
  for (let attempt = 1; ; attempt++) {
    const lease = await tryAcquire(digest, runDir, probe);
    if (lease || attempt === ATTEMPTS) return lease;
    await sleep(20 + Math.random() * 130);
  }
}

/**
 * Владеет ли кто-то живой — не занимая владения (супервизор спрашивает о замке агента).
 * Каталога нет — никто; непонятный ответ сокета — владеет, как при захвате.
 */
export async function posixLeaseHeld(digest, { runDir = defaultRunDir(), probe = probeSocket } = {}) {
  let names;
  try { names = await readdir(runDir); } catch (error) { if (error.code === "ENOENT") return false; throw error; }
  for (const name of names) {
    if (name.startsWith(`${digest}.`) && await probe(join(runDir, name))) return true;
  }
  return false;
}
