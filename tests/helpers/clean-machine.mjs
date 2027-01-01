// Чистая машина для проверок с сервером панели: тест не видит того, что есть на компьютере,
// где его запустили. Иначе он проверяет разное у разработчика и в CI: у разработчика —
// вход в Claude и ChatGPT, папка Liver с данными на рабочем столе, ~/.claude и ~/.codex,
// метки версий и сеть git, видеокарта и свободное место; на только что поднятой машине CI
// ничего этого нет (docs/РАЗРАБОТКА.md, «Чем CI отличается от машины разработчика»).
//
// cleanEnv(home) — окружение сервера: профиль, данные программ и каталоги панели — внутри
// home; переменные сессии агента (все TELEGRAM_* и AGENT_*, в том числе пути песочницы
// sandbox.mjs) и указатели на живые каталоги движков сняты. PATH и системные переменные
// остаются: без них не запустится ни node, ни PowerShell. Предел: PowerShell через
// [Environment]::GetFolderPath видит настоящий профиль, а не USERPROFILE, — тесты с сервером
// его так не спрашивают.
// cleanProfileEnv(home) — то же без каталогов панели: для тестов раскладки данных в профиле.
// cleanPanelOptions() — подмены того, что сервер панели по умолчанию спрашивает у машины:
// аккаунты (не подключены, как на чистой машине), проверка обновлений (без git и сети),
// железо, уже скачанные модели и место на диске, программа окна (не стоит и не ставится). Тест передаёт свои подмены поверх.

import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { AGENT_ENV } from "./agent-env.mjs";
import { accelerationView, installNeeds, localModelsStatus, readCatalog, recommend } from "../../console-core/model-install.mjs";
import { modelServerStatus } from "../../console-core/model-server/index.mjs";
import { currentVersion } from "../../console-core/update.mjs";

const GiB = 1024 ** 3;

// Переменные, которые ведут в живое этой машины мимо профиля: Claude и Codex (каталоги,
// песочница сессии, в которой запущен тест), Ollama и LM Studio (модели, адрес сервера),
// каталоги XDG (на Linux и macOS — данные программ).
const LIVE_POINTERS = /^(CODEX_|CLAUDE_|OLLAMA_|LMSTUDIO_|XDG_(CONFIG|DATA|CACHE|STATE)_HOME$|ELECTRON_RUN_AS_NODE$)/i;
// Переменные профиля: на Windows — USERPROFILE и папки AppData, на Linux и macOS — HOME и XDG.
const PROFILE = /^(USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA)$/i;

/** Профиль внутри home: те же переменные на всех системах (код читает то USERPROFILE, то HOME). */
export function profileEnv(home) {
  const env = {
    USERPROFILE: home, HOME: home,
    APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), XDG_CACHE_HOME: join(home, ".cache"),
  };
  for (const dir of [env.APPDATA, env.LOCALAPPDATA, env.XDG_CONFIG_HOME]) mkdirSync(dir, { recursive: true });
  return env;
}

/** Окружение на временном профиле home без каталогов панели: панель ищет свои данные в
 *  профиле сама, как у владельца после установки (папка Liver, прежние раскладки). */
export function cleanProfileEnv(home, base = process.env) {
  const env = {};
  for (const [name, value] of Object.entries(base)) {
    if (AGENT_ENV.test(name) || LIVE_POINTERS.test(name) || PROFILE.test(name)) continue;
    env[name] = value;
  }
  return { ...env, ...profileEnv(home) };
}

/** Окружение сервера панели на временном профиле home. */
export function cleanEnv(home, base = process.env) {
  return {
    ...cleanProfileEnv(home, base),
    AGENT_CONSOLE_HOME: join(home, "panel"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(home, "claude"),
    AGENT_CONSOLE_CODEX_CHANNELS: join(home, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(home, "secretary"),
  };
}

/** Аккаунты чистой машины: программы стоят, вход не выполнен. */
export const offlineAccounts = () => ({
  status: async () => ({ claude: { installed: true, connected: false, plan: "" }, codex: { installed: true, connected: false, plan: "" } }),
  loginClaude: async () => ({ opened: false }),
  loginCodex: async () => ({ authUrl: "" }),
});

/** Обновлений нет: ни git, ни сети. */
export const noUpdates = () => ({
  check: async () => ({ supported: true, current: currentVersion(), latest: currentVersion(), available: false, notes: "", target: null }),
  apply: async () => { throw new Error("updates are not installed in tests"); },
});

// Железо — постоянное: средний компьютер без отдельной видеокарты (форма — как у hardware.mjs).
export const PLAIN_HARDWARE = Object.freeze({
  platform: process.platform, cpu: { arch: "x64", nodeArch: "x64", model: "Test CPU" },
  memory: { totalBytes: 16 * GiB, availableBytes: 8 * GiB, limitBytes: null }, gpus: [], libc: null, notes: [],
});

/** Модели на этом компьютере: настоящие каталог и чтение своих файлов (внутри временной
 *  панели), а железо, чужие скачанные модели и свободное место — подставные. Установка — отказ. */
export function cleanLocalModels() {
  const refuse = async () => { throw new Error("models are not installed in tests"); };
  return {
    catalog: readCatalog, recommend, status: localModelsStatus, server: modelServerStatus, acceleration: accelerationView,
    detect: async () => PLAIN_HARDWARE,
    external: async () => [],
    needs: (options) => installNeeds({ ...options, freeBytes: () => 200 * GiB }),
    install: refuse, remove: refuse, disable: refuse, accelerate: refuse, useExternal: refuse,
  };
}

/** Telegram на проверку токена (getMe): бота с таким токеном нет — так он отвечает на выдуманный. */
export const unknownBot = async () => ({ status: 401, json: async () => ({ ok: false, error_code: 401, description: "Unauthorized" }) });

/** Подмены для startServer/createPanel: всё, что сервер иначе спросил бы у этой машины и у Telegram. */
export function cleanPanelOptions() {
  return { fetchImpl: unknownBot, accounts: offlineAccounts(), updater: noUpdates(), localModels: cleanLocalModels(), windowShell: { ensure: async () => ({ state: "absent" }), status: () => ({ state: "absent" }) } };
}
