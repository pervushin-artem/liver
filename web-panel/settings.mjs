// Настройки веб-панели: порт и секрет, по которому open.mjs получает
// одноразовую ссылку входа. Файл — %AGENT_CONSOLE_HOME%\web-panel.json, в
// профиле пользователя: кто может его прочитать, тот и так владеет этим
// Windows-аккаунтом.
//
// Испорченный файл (оборванная запись, правка руками) панель не запирает: при запуске он
// откладывается рядом (<имя>.corrupt-<время>), а настройки создаются заново — с тем, что в нём
// уцелело: верный секрет и верный порт остаются прежними. Сам текст ошибки разбора никуда не
// выводится: в нём бывает кусок файла, то есть секрет.

import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

import { consoleHome, writeFileAtomic } from "../console-core/index.mjs";
import { withFileLock } from "../console-core/file-lock.mjs";
import { readJsonOptional, readJsonOrDefault, readJsonState, retryTransient } from "../console-core/fsutil.mjs";
import { panelTranslator, readHeadless } from "../console-core/i18n.mjs";
import { securePrivateRoots } from "../console-core/private-dirs.mjs";
import { openRestartLog } from "./restart-log.mjs";

export const DEFAULT_PORT = 47821;
/** На сервере без экрана — другой: туннель SSH занимает тот же номер на компьютере человека, где бывает своя панель. */
export const HEADLESS_PORT = 47822;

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
 * его, испорчен или не читается — исключение словами для человека. write — запись файла (подмена
 * в тестах).
 */
export function readPanelSettings(env = process.env, { create = false, log = (text) => report(env, text), write = writeFileAtomic } = {}) {
  const path = panelSettingsPath(env);
  const t = panelTranslator(env);
  const problem = (key, params) => new Error(t(key, { path, ...params }));
  // Каждый сбой называет то, на чём случился: сам файл настроек или папку и замок рядом с ним.
  const aboutFile = (fn) => {
    try { return fn(); } catch (error) {
      if (error instanceof SyntaxError) throw problem("open.settings_bad");
      if (typeof error?.code === "string") throw problem("open.settings_unreadable", { code: error.code });
      throw error;
    }
  };
  const aboutPlace = (fn, place) => {
    try { return fn(); } catch (error) {
      if (typeof error?.code === "string") throw problem("open.data_unavailable", { path: error.path ?? place, code: error.code });
      throw error;
    }
  };
  if (!create) {
    const raw = aboutFile(() => readJsonOptional(path));
    if (raw === null) throw problem("open.settings_missing");
    if (!complete(raw)) throw problem("open.settings_bad");
    return raw;
  }
  // Каталоги закрываются до того, как секрет появится на диске.
  aboutPlace(() => {
    securePrivateRoots(env);
  }, consoleHome(env));
  const ready = aboutFile(() => readJsonOrDefault(path));
  if (complete(ready)) return ready;
  // Создаёт один: два запуска разом записали бы два разных секрета, и один остался бы с чужим.
  const lock = join(consoleHome(env), "web-panel.lock");
  const say = (key, params) => log(t(key, { path, ...params }));
  return aboutPlace(() => withFileLock(lock, (held) => aboutFile(() => createSettings(path, { say, write, held, env })),
    { busy: () => lockBusy(lock) }), lock);
}

const lockBusy = (path) => Object.assign(new Error("lock is busy"), { code: "EBUSY", path });

/**
 * Под замком: файл мог появиться, пока его ждали, — тогда он и берётся. Новые настройки не
 * записались — отложенный файл возвращается на место: иначе следующий запуск нашёл бы пустое
 * место и уцелевшие секрет и порт пропали бы.
 */
function createSettings(path, { say, write, held, env }) {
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
    port: goodPort(kept.port) ? kept.port : readHeadless(env) ? HEADLESS_PORT : DEFAULT_PORT,
    secret: goodSecret(kept.secret) ? kept.secret : randomBytes(32).toString("base64url"),
  };
  // Сразу после переноса: сорвётся запись — владелец уже знает, где его файл.
  if (aside) say("open.settings_corrupt", { aside, port: settings.port });
  try {
    // Компьютер уснул посреди хода — замок мог достаться другому: его настройки не затираются.
    if (!held()) throw lockBusy(path);
    write(path, `${JSON.stringify(settings, null, 2)}\n`);
  } catch (error) {
    if (aside && !existsSync(path)) {
      try {
        retryTransient(() => renameSync(aside, path), { attempts: 10, stepMs: 30 });
        say("open.settings_returned");
      } catch { /* остался рядом — где, уже сказано */ }
    }
    throw error;
  }
  return settings;
}
