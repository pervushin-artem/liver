// Настройки веб-панели: порт и секрет, по которому open.mjs получает
// одноразовую ссылку входа. Файл — %AGENT_CONSOLE_HOME%\web-panel.json, в
// профиле пользователя: кто может его прочитать, тот и так владеет этим
// Windows-аккаунтом.
//
// Испорченный файл (оборванная запись, правка руками) панель не запирает: при запуске он
// откладывается рядом (<имя>.corrupt-<время>), а настройки создаются заново — с тем, что в нём
// уцелело: верный секрет и верный порт остаются прежними. Сам текст ошибки разбора никуда не
// выводится: в нём бывает кусок файла, то есть секрет.

import { join } from "node:path";
import { randomBytes } from "node:crypto";

import { consoleHome, writeFileAtomic } from "../console-core/index.mjs";
import { withFileLock } from "../console-core/file-lock.mjs";
import { readJsonOptional, readJsonOrDefault, readJsonState } from "../console-core/fsutil.mjs";
import { panelTranslator } from "../console-core/i18n.mjs";
import { pidAlive } from "../console-core/platform/processes.mjs";
import { securePrivateRoots } from "../console-core/private-dirs.mjs";
import { openRestartLog } from "./restart-log.mjs";

export const DEFAULT_PORT = 47821;

export function panelSettingsPath(env = process.env) {
  return join(consoleHome(env), "web-panel.json");
}

const goodSecret = (value) => typeof value === "string" && value !== "";
const goodPort = (value) => Number.isInteger(value) && value > 0 && value < 65536;
const complete = (raw) => goodSecret(raw?.secret) && goodPort(raw?.port);

/** Кто открывает панель, видит строку в консоли; окно Liver консоли не показывает — поэтому и в server.log. */
function report(env, text) {
  console.error(text);
  openRestartLog(join(consoleHome(env), "server.log"))("settings", text);
}

/**
 * { port, secret, … } из файла. create — запуск панели (server.mjs, open.mjs): нет файла или он
 * испорчен — создать (log — сказать, что прежний отложен). Без create файл только читается: нет
 * его, испорчен или не читается — исключение словами для человека.
 */
export function readPanelSettings(env = process.env, { create = false, log = (text) => report(env, text) } = {}) {
  const path = panelSettingsPath(env);
  const problem = (key, params) => new Error(panelTranslator(env)(key, { path, ...params }));
  try {
    if (!create) {
      const raw = readJsonOptional(path);
      if (raw === null) throw problem("open.settings_missing");
      if (!complete(raw)) throw problem("open.settings_bad");
      return raw;
    }
    // Каталоги закрываются до того, как секрет появится на диске.
    securePrivateRoots(env);
    const ready = readJsonOrDefault(path);
    if (complete(ready)) return ready;
    // Создаёт один: два запуска разом записали бы два разных секрета, и один остался бы с чужим.
    return withFileLock(join(consoleHome(env), "web-panel.lock"), () => createSettings(path, (aside, port) => log(problem("open.settings_corrupt", { aside, port }).message)),
      { alive: pidAlive, busy: () => problem("open.settings_unreadable", { code: "EBUSY" }) });
  } catch (error) {
    if (error instanceof SyntaxError) throw problem("open.settings_bad");
    if (typeof error?.code === "string") throw problem("open.settings_unreadable", { code: error.code });
    throw error;
  }
}

/** Под замком: файл мог появиться, пока его ждали, — тогда он и берётся. */
function createSettings(path, onAside) {
  let left = null;     // что разобралось в испорченном файле
  let aside = null;
  const found = readJsonState(path, {
    valid: (raw) => { left = raw; return complete(raw); },
    onCorrupt: (moved) => { aside = moved.aside; },
  });
  if (found) return found;
  const kept = left && typeof left === "object" && !Array.isArray(left) ? left : {};
  const settings = {
    ...kept,
    port: goodPort(kept.port) ? kept.port : DEFAULT_PORT,
    secret: goodSecret(kept.secret) ? kept.secret : randomBytes(32).toString("base64url"),
  };
  writeFileAtomic(path, `${JSON.stringify(settings, null, 2)}\n`);
  if (aside) onAside(aside, settings.port);
  return settings;
}
