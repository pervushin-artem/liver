// Где что лежит. Единственное место, где пути выводятся из окружения.
//
// Реестр (config.json) и роли агентов живут ВНЕ репозитория: репозиторий — это
// код панели, а не список чьих-то агентов. Каталоги состояния агентов — в данных Liver
// (agents/claude, agents/codex); Telegram-плагину путь передаёт лаунчер.
// Переменные AGENT_CONSOLE_* нужны тестам: проверка обязана работать на
// временных каталогах и не трогать живое состояние.
//
// Папка Liver (просьба владельца 02.12.2026: всё в одной понятной папке, без скрытых
// кешей): app — программа, data — данные, рядом. Установщик (install/install.mjs) ставит её,
// куда выбрал человек, и кладёт в data метку: данные рядом с программой сильнее остальных
// правил (ownDataRoot). Без установщика место — <рабочий стол>/Liver/data на любой системе.
// Установка с данными в прежних местах (~/.agent-console и соседи) работает с ними, пока install/move-to-liver.mjs их не перенесёт; последним шагом он кладёт метку
// liver-data.json. Итого: есть метка или нет прежнего каталога панели — Liver, иначе
// прежние места. Явные переменные AGENT_CONSOLE_* сильнее обоих. Зеркало для PowerShell —
// Get-LiverDataRoot в panel/agent-config.ps1 (и Get-PanelI18nHome в panel/i18n.ps1).

import { existsSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const LIVER_MARKER = "liver-data.json";

/**
 * Рабочий стол. Windows и macOS — Desktop в профиле. Linux — XDG_DESKTOP_DIR из
 * ~/.config/user-dirs.dirs: в русской системе это «Рабочий стол», а не Desktop.
 */
export function desktopDir(env = process.env, platform = process.platform) {
  const home = env.USERPROFILE || env.HOME || homedir();
  if (platform === "linux") {
    const config = String(env.XDG_CONFIG_HOME ?? "").trim() || join(home, ".config");
    try {
      const line = /^\s*XDG_DESKTOP_DIR\s*=\s*"([^"]*)"/m.exec(readFileSync(join(config, "user-dirs.dirs"), "utf8"));
      const dir = line?.[1].replace(/^\$HOME(?=\/|$)/, home);
      // Каталог, равный самому профилю, — «рабочего стола нет»: папку Liver в корень профиля не кладём.
      if (dir && isAbsolute(dir) && resolve(dir) !== resolve(home)) return resolve(dir);
    } catch { /* файла нет — обычный Desktop */ }
  }
  return resolve(join(home, "Desktop"));
}

/** <рабочий стол>/Liver/data — без оглядки на метку: куда переезжать. */
export function liverDataTarget(env = process.env) {
  return resolve(join(desktopDir(env), "Liver", "data"));
}

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const samePath = (a, b) => (process.platform === "linux" ? resolve(a) === resolve(b) : resolve(a).toLowerCase() === resolve(b).toLowerCase());

/**
 * Данные рядом с программой: <Liver>/app → <Liver>/data с меткой. Только в настоящем профиле:
 * проверка с подставным профилем, запущенная из установленной папки, не должна дойти до
 * живых данных.
 */
export function ownDataRoot(env = process.env, repo = REPO) {
  const dir = join(dirname(repo), "data");
  if (!existsSync(join(dir, LIVER_MARKER))) return null;
  try { return samePath(env.USERPROFILE || env.HOME || homedir(), userInfo().homedir) ? dir : null; } catch { return null; }
}

/** Папка данных Liver с меткой: рядом с программой или на рабочем столе; иначе null. */
export function liverDataRoot(env = process.env, repo = REPO) {
  const own = ownDataRoot(env, repo);
  if (own) return own;
  const dir = liverDataTarget(env);
  return existsSync(join(dir, LIVER_MARKER)) ? dir : null;
}

/** Прежнее место (до Liver) — для переезда и сообщений. */
export function legacyDataDirs(env = process.env) {
  const home = env.USERPROFILE || homedir();
  return {
    panel: resolve(join(home, ".agent-console")),
    claude: resolve(join(home, ".claude", "channels")),
    codex: resolve(join(home, ".codex", "channels")),
    secretary: resolve(join(home, ".secretary")),
  };
}

/** Место в Liver для части данных: panel | claude | codex | secretary. */
export function liverDirs(root) {
  return { panel: join(root, "panel"), claude: join(root, "agents", "claude"), codex: join(root, "agents", "codex"), secretary: join(root, "secretary") };
}

/** Где сейчас данные: папка Liver (метка или новая установка) или прежние места — null. */
export function activeLiverRoot(env = process.env) {
  return liverDataRoot(env) ?? (existsSync(legacyDataDirs(env).panel) ? null : liverDataTarget(env));
}

function dataDir(env, part) {
  const root = activeLiverRoot(env);
  return root ? liverDirs(root)[part] : legacyDataDirs(env)[part];
}

export function consoleHome(env = process.env) {
  const override = String(env.AGENT_CONSOLE_HOME ?? "").trim();
  return resolve(override || dataDir(env, "panel"));
}

export function configPath(env = process.env) {
  return join(consoleHome(env), "config.json");
}

export function claudeChannelsRoot(env = process.env) {
  const override = String(env.AGENT_CONSOLE_CLAUDE_CHANNELS ?? "").trim();
  return resolve(override || dataDir(env, "claude"));
}

/** Каталог состояния Claude-агента: токен, access.json, session.id, model.txt. */
export function agentStateDir(agentId, env = process.env) {
  return join(claudeChannelsRoot(env), agentId);
}

export function codexChannelsRoot(env = process.env) {
  const override = String(env.AGENT_CONSOLE_CODEX_CHANNELS ?? "").trim();
  return resolve(override || dataDir(env, "codex"));
}

/** Каталог состояния агента Codex: token.dpapi, access.json, state\ моста. */
export function codexAgentStateDir(agentId, env = process.env) {
  return join(codexChannelsRoot(env), agentId);
}

/** Каталог состояния агента любого движка. */
export function stateDirOf(agent, env = process.env) {
  return agent?.engine === "codex" ? codexAgentStateDir(agent.id, env) : agentStateDir(agent.id, env);
}

/** Домашняя папка самого Codex (config.toml, models_cache.json). */
export function codexHome(env = process.env) {
  const override = String(env.CODEX_HOME ?? "").trim();
  return resolve(override || join(env.USERPROFILE || homedir(), ".codex"));
}

/** Промпт по умолчанию — рядом с реестром, в agents\<id>\prompt.md. */
export function defaultPromptFile(agentId) {
  return `agents/${agentId}/prompt.md`;
}

/** Агенты-секретари: каталог на аккаунт с secretary.json (вне реестра). */
export function secretaryRoot(env = process.env) {
  const override = String(env.AGENT_CONSOLE_SECRETARY_HOME ?? "").trim();
  return resolve(override || dataDir(env, "secretary"));
}

/** Второй фактор и одобренные списки доступа: %AGENT_CONSOLE_HOME%\security. */
export function securityDir(env = process.env) {
  return join(consoleHome(env), "security");
}

/** Относительный путь в реестре считается от каталога реестра. */
export function resolveFromHome(path, env = process.env) {
  if (!path) return "";
  return isAbsolute(path) ? resolve(path) : resolve(consoleHome(env), path);
}
