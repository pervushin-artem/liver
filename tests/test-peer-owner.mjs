// Вход в панель — только от процесса того же пользователя системы
// (console-core/platform/peer-owner.mjs). На Linux и macOS проверяется и настоящее
// подключение; чужого пользователя изображает другой uid.
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { connect, createServer } from "node:net";

import { listedByLsof, ownerFromProc, peerIsSameUser } from "../console-core/platform/peer-owner.mjs";

const HEAD = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
const row = (local, remote, uid, state = "01") => `   1: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000  ${uid}        0 12345 1 0000000000000000 20 4 30 10 -1`;
// 50000 = C350, 8787 = 2253
const ports = { clientPort: 50000, serverPort: 8787, order: "LE" };

test("/proc/net/tcp: владелец стороны браузера, а не сервера; только установленное и только 127.0.0.1", () => {
  const server = row("0100007F:2253", "0100007F:C350", 1000);
  const client = row("0100007F:C350", "0100007F:2253", 1001);
  assert.equal(ownerFromProc([HEAD, server, client].join("\n"), ports), 1001);
  assert.equal(ownerFromProc([HEAD, server].join("\n"), ports), null, "сторона сервера — не браузер");
  assert.equal(ownerFromProc(row("0100007F:C350", "0100007F:2253", 1000, "06"), ports), null, "закрытое");
  assert.equal(ownerFromProc(row("0200007F:C350", "0100007F:2253", 1000), ports), null, "другой адрес");
  assert.equal(ownerFromProc("", ports), null);
  const mapped = "0000000000000000FFFF00000100007F";
  assert.equal(ownerFromProc(row(`${mapped}:C350`, `${mapped}:2253`, 1002), ports), 1002, "IPv4 внутри IPv6-сокета");
  assert.equal(ownerFromProc(row("7F000001:C350", "7F000001:2253", 1003), { ...ports, order: "BE" }), 1003);
});

test("lsof: засчитывается только направление от браузера к панели", () => {
  assert.equal(listedByLsof("p10\nf5\nn127.0.0.1:50000->127.0.0.1:8787\n", ports), true);
  assert.equal(listedByLsof("p10\nf5\nn127.0.0.1:8787->127.0.0.1:50000\n", ports), false, "это сам сервер");
  assert.equal(listedByLsof("n127.0.0.1:50000->127.0.0.1:87870\n", ports), false);
  assert.equal(listedByLsof("", ports), false);
});

test("не удалось узнать владельца — отказ; на Windows проверки нет", async () => {
  assert.equal(await peerIsSameUser({ clientPort: 50000, serverPort: 8787, platform: "win32" }), true);
  assert.equal(await peerIsSameUser({ clientPort: 50000, serverPort: 8787, platform: "freebsd", uid: 1000 }), false);
  for (const platform of ["linux", "darwin"]) {
    assert.equal(await peerIsSameUser({ clientPort: undefined, serverPort: 8787, platform, uid: 1000 }), false);
    assert.equal(await peerIsSameUser({ clientPort: 50000, serverPort: 8787, platform, uid: null }), false);
  }
});

test("настоящее подключение: своё принимается, с чужим uid — нет", { skip: process.platform === "win32" && "только Linux и macOS" }, async () => {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const serverPort = server.address().port;
  const accepted = once(server, "connection");
  const client = connect(serverPort, "127.0.0.1");
  try {
    const [socket] = await accepted;
    const clientPort = socket.remotePort;
    assert.equal(await peerIsSameUser({ clientPort, serverPort }), true);
    assert.equal(await peerIsSameUser({ clientPort, serverPort, uid: process.getuid() + 12345 }), false);
    assert.equal(await peerIsSameUser({ clientPort: serverPort, serverPort: clientPort === 1 ? 2 : 1 }), false, "такого подключения нет");
    socket.destroy();
  } finally {
    client.destroy();
    server.close();
  }
});
