// Настройки веб-панели: порт и секрет, по которому open.mjs получает
// одноразовую ссылку входа. Файл — %AGENT_CONSOLE_HOME%\web-panel.json, в
// профиле пользователя: кто может его прочитать, тот и так владеет этим
// Windows-аккаунтом.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

import { consoleHome, writeFileAtomic } from "../console-core/index.mjs";
import { securePrivateRoots } from "../console-core/private-dirs.mjs";

export const DEFAULT_PORT = 47821;

export function panelSettingsPath(env = process.env) {
  return join(consoleHome(env), "web-panel.json");
}

export function readPanelSettings(env = process.env, { create = false } = {}) {
  // create — запуск панели (server.mjs, open.mjs): каталоги закрываются до того,
  // как секрет появится на диске.
  if (create) {
    securePrivateRoots(env);
  }
  const path = panelSettingsPath(env);
  if (existsSync(path)) {
    const raw = JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, ""));
    if (raw.secret && Number.isInteger(raw.port)) return raw;
  }
  if (!create) throw new Error(`нет настроек веб-панели: ${path}`);
  const settings = { port: DEFAULT_PORT, secret: randomBytes(32).toString("base64url") };
  writeFileAtomic(path, `${JSON.stringify(settings, null, 2)}\n`);
  return settings;
}
