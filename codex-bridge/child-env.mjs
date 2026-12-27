// Токен бота не попадает к программам, которые запускает мост.
//
// Codex отдаёт своё окружение командам: с TELEGRAM_BOT_TOKEN в окружении app-server
// команда печатала токен (исполнением, Codex 0.166, Windows, 30.11.2026), и шифрование
// token.dpapi ничего не давало. Поэтому мост забирает токен и сразу удаляет переменную,
// а окружение дочерних программ очищает ещё раз.
//
// Модуль без зависимостей: старый лаунчер копирует мост в свой каталог.

// Программы Windows не ищутся в текущей папке: подложенная туда запустилась бы вне песочницы
// (подробно — console-core/platform/exec-search.mjs). Действует на весь мост и наследуется.
if (process.platform === "win32") process.env.NoDefaultCurrentDirectoryInExePath = "1";

/**
 * cmd.exe полным путём. Проверки песочницы исполняются в рабочей папке агента, и
 * подложенный туда cmd.exe мог бы подделать их результат.
 */
export function windowsCmd(env = process.env) {
  return `${env.SystemRoot || env.windir || "C:\\Windows"}\\System32\\cmd.exe`;
}

// Имена переменных Windows не различают регистр, поэтому сравнение без него.
const isBotToken = (name) => name.toUpperCase() === "TELEGRAM_BOT_TOKEN";

// Список допущенных и профили чатов от лаунчера (console-core/approved-access.mjs) командам
// тоже ни к чему.
const APPROVED = "TELEGRAM_APPROVED_ACCESS";
const APPROVED_CHATS = "TELEGRAM_APPROVED_CHATS";
const isHidden = (name) => isBotToken(name) || [APPROVED, APPROVED_CHATS].includes(name.toUpperCase());

/** Забрать сверенный список доступа (строка JSON или ""). */
export function takeApprovedAccess(env = process.env) {
  const value = String(env[APPROVED] ?? "");
  delete env[APPROVED];
  return value;
}

/** Забрать сверенные профили чатов «сессии на чат» (строка JSON или ""). */
export function takeApprovedChats(env = process.env) {
  const value = String(env[APPROVED_CHATS] ?? "");
  delete env[APPROVED_CHATS];
  return value;
}

/** Забрать токен из окружения: после вызова его там нет. Звать до запуска любых программ. */
export function takeBotToken(env = process.env) {
  let token = "";
  for (const name of Object.keys(env).filter(isBotToken)) {
    token ||= String(env[name] ?? "").trim();
    delete env[name];
  }
  return token;
}

/** Копия окружения для дочерней программы — без токена бота и списка допущенных. */
export function childEnv(env = process.env, extra = {}) {
  return Object.fromEntries(Object.entries({ ...env, ...extra }).filter(([name]) => !isHidden(name)));
}

// Что видят КОМАНДЫ агента. Codex отдаёт им всё своё окружение, а в нём бывают ключи и
// пароли владельца (исполнением, 0.166, 30.11.2026: команда видела и API-ключ, и
// DATABASE_URL). Список разрешающий: по слову KEY или TOKEN пароль внутри адреса не
// найти, а незнакомую переменную — тем более. Самому Codex остаётся всё: ему нужны вход,
// прокси и переменные MCP-серверов владельца. Сравнение у Codex без учёта регистра.
const COMMAND_ENV = [
  // Windows
  "PATH", "PATHEXT", "COMSPEC", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "OS", "TEMP", "TMP",
  "USERNAME", "USERDOMAIN", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
  "PROGRAMDATA", "ALLUSERSPROFILE", "PUBLIC", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432",
  "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMW6432", "PSMODULEPATH",
  "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "NODEFAULTCURRENTDIRECTORYINEXEPATH",
  // Linux и macOS
  "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TERM", "TZ", "LANG", "LANGUAGE", "LC_*",
  // Где стоят инструменты разработки: это пути, а не ключи
  "JAVA_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT", "GOPATH", "GOROOT", "CARGO_HOME", "RUSTUP_HOME",
  "DOTNET_ROOT", "NVM_DIR", "VIRTUAL_ENV", "PYTHONUTF8", "PYTHONIOENCODING",
  // Памятка агенту называет эти переменные (console-core/agent-guide.md); по движку сессии
  // команды владельца отказывают слабой модели (console-core/caller.mjs)
  "AGENT_CONSOLE_AGENT_ID", "AGENT_CONSOLE_ENGINE", "AGENT_CONSOLE_PROJECT_ID", "AGENT_PROJECT_DIR", "AGENT_PROJECT_DATA_DIR",
];
// В адресе прокси бывает пароль, поэтому — только командам, которым разрешена сеть.
const NETWORK_ENV = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"];

/** Аргументы `codex app-server`: какие переменные видят команды агента. */
export function commandEnvArgs({ network = false } = {}) {
  const names = [...COMMAND_ENV, ...(network ? NETWORK_ENV : [])];
  return [
    "-c", 'shell_environment_policy.inherit="all"',
    "-c", `shell_environment_policy.include_only=${JSON.stringify(names)}`,
  ];
}
