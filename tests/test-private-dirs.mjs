// Каталоги состояния и файлы в них — только своему пользователю (Linux/macOS),
// console-core/private-dirs.mjs. Логика проверяется везде на поддельной файловой
// системе, настоящие права — там, где они есть (CI на Ubuntu).
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { privateRoots, securePrivateDir, securePrivateRoots } from "../console-core/private-dirs.mjs";
import { writeFileAtomic } from "../console-core/fsutil.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const posix = process.platform !== "win32";
const mode = (path) => statSync(path).mode & 0o777;

function fakeFs({ uid = 1000, mode: initial = 0o40755, chmodWorks = true } = {}) {
  const calls = [];
  let current = initial;
  return {
    calls,
    mkdirSync: (dir, options) => calls.push(["mkdir", options.mode]),
    statSync: () => ({ uid, mode: current }),
    chmodSync: (dir, next) => { calls.push(["chmod", next]); if (chmodWorks) current = 0o40000 | next; },
  };
}

test("открытый каталог закрывается, закрытый не трогается", () => {
  const open = fakeFs();
  securePrivateDir("/x", { platform: "linux", uid: 1000, fs: open });
  assert.deepEqual(open.calls, [["mkdir", 0o700], ["chmod", 0o700]]);
  const closed = fakeFs({ mode: 0o40700 });
  securePrivateDir("/x", { platform: "darwin", uid: 1000, fs: closed });
  assert.deepEqual(closed.calls, [["mkdir", 0o700]]);
});

test("чужой каталог и chmod, который не подействовал, — отказ, а не тихая работа", () => {
  const foreign = fakeFs({ uid: 0, mode: 0o40700 });
  assert.throws(() => securePrivateDir("/x", { platform: "linux", uid: 1000, fs: foreign }), { key: "files.error.foreign_owner" });
  const stuck = fakeFs({ chmodWorks: false });
  assert.throws(() => securePrivateDir("/x", { platform: "linux", uid: 1000, fs: stuck }), { key: "files.error.not_private" });
});

test("на Windows ничего не меняется", () => {
  const fs = fakeFs();
  securePrivateDir("C:/x", { platform: "win32", uid: undefined, fs });
  assert.deepEqual(fs.calls, []);
});

test("настоящие права: корни 0700, файл 0600, в том числе поверх открытого", { skip: !posix && "права POSIX есть только на Linux/macOS" }, () => {
  const home = mkdtempSync(join(tmpdir(), "private-dirs-"));
  try {
    const env = {
      AGENT_CONSOLE_HOME: join(home, "console"),
      AGENT_CONSOLE_CLAUDE_CHANNELS: join(home, "claude", "channels"),
      AGENT_CONSOLE_CODEX_CHANNELS: join(home, "codex", "channels"),
      AGENT_CONSOLE_SECRETARY_HOME: join(home, "secretary"),
    };
    mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
    chmodSync(env.AGENT_CONSOLE_HOME, 0o755);
    const legacy = join(home, "legacy-state");
    securePrivateRoots(env, [legacy]);
    for (const dir of [...privateRoots(env), legacy]) assert.equal(mode(dir), 0o700, dir);

    const file = join(env.AGENT_CONSOLE_HOME, "token");
    writeFileSync(file, "old");
    chmodSync(file, 0o644);
    writeFileAtomic(file, "new");
    assert.equal(readFileSync(file, "utf8"), "new");
    assert.equal(mode(file), 0o600);
  } finally { removeTestDir(home); }
});

test("каждая точка входа, которая пишет состояние, закрывает каталоги", () => {
  // settings.mjs — общее начало server.mjs и open.mjs: там рождается секрет панели.
  // Команды таймеров зовут и агенты из песочницы, поэтому там — только демон.
  const entries = [
    "web-panel/settings.mjs", "console-core/timers-cli.mjs", "console-core/guard-cli.mjs", "console-core/model-cli.mjs",
    "claude-router/router.mjs", "codex-bridge/bridge.mjs", "secretary-bridge/bridge.mjs",
    "console-core/launch-codex.mjs", "console-core/launch-claude-chats.mjs", "console-core/launch-claude-shared.mjs", "console-core/launch-secretary.mjs",
    "console-core/service/service.mjs", "console-core/model-server/daemon.mjs",
  ];
  for (const entry of entries) {
    assert.match(readFileSync(join(ROOT, entry), "utf8"), /^\s*(if \(.*\) )?securePrivateRoots\(/m, `${entry}: нет вызова securePrivateRoots()`);
  }
});
