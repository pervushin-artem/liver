// Предзагрузка для тестов моста Codex целиком (node --import <этот файл> bridge.mjs): вместо
// настоящего `codex app-server` мост запускает поддельный (tests/fixtures/fake-codex-app-server.mjs).
// Подмена — по имени программы: CODEX_CLI_PATH=fake-codex. Сценарий, журнал и каталог rollout — из
// FAKE_CODEX_SCRIPT, FAKE_CODEX_LOG и FAKE_CODEX_ROLLOUTS этого процесса: окружение app-server мост чистит (child-env.mjs), поэтому они
// уходят аргументами.
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

const FAKE = fileURLToPath(new URL("./fake-codex-app-server.mjs", import.meta.url));
const realSpawn = childProcess.spawn;
childProcess.spawn = function spawn(command, args = [], options = {}) {
  if (command !== "fake-codex") return realSpawn.call(this, command, args, options);
  const extra = ["--script", process.env.FAKE_CODEX_SCRIPT ?? "", "--log", process.env.FAKE_CODEX_LOG ?? "", "--rollouts", process.env.FAKE_CODEX_ROLLOUTS ?? ""];
  return realSpawn.call(this, process.execPath, [FAKE, ...extra, ...args], options);
};
// Мост берёт spawn именованным импортом ESM: без этого он видел бы прежнюю функцию.
syncBuiltinESMExports();
