// Вето «MCP-серверу нужна авторизация» у Claude Code — перенос Clear-ChannelPluginAuthVeto
// (panel/channel-plugin.ps1) для Linux и macOS.
//
// CLI хранит вердикт в ОДНОМ глобальном файле ~/.claude/mcp-needs-auth-cache.json, без
// привязки к агенту. Стоит один раз запустить Claude Code без TELEGRAM_STATE_DIR (соседний
// проект, сессия в редакторе) — плагин падает с «TELEGRAM_BOT_TOKEN required», получает
// вето и дальше не стартует ни у кого, даже с верным токеном (разобрано 21.08.2026).
// Это кэш, а не настройка: перед запуском агента записи плагина Telegram снимаются,
// остальное остаётся. Нечитаемый файл удаляется целиком — CLI создаст его заново.

import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { stripBom, writeFileAtomic } from "./fsutil.mjs";

export const authCachePath = (env = process.env) => join(env.HOME || env.USERPROFILE || homedir(), ".claude", "mcp-needs-auth-cache.json");

/** {status: absent|clean|cleared|reset|failed, removed, error}. */
export function clearChannelAuthVeto(file, { prefix = "plugin:telegram" } = {}) {
  if (!existsSync(file)) return { status: "absent", removed: [], error: null };
  let parsed = null;
  try {
    const raw = stripBom(readFileSync(file, "utf8"));
    if (raw.trim()) parsed = JSON.parse(raw);
  } catch (error) {
    if (error.code && error.code !== "ENOENT") return { status: "failed", removed: [], error: error.message };
  }
  try {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      rmSync(file, { force: true });
      return { status: "reset", removed: [], error: null };
    }
    const removed = Object.keys(parsed).filter((key) => key.toLowerCase().startsWith(prefix));
    if (!removed.length) return { status: "clean", removed: [], error: null };
    const kept = Object.fromEntries(Object.entries(parsed).filter(([key]) => !removed.includes(key)));
    if (Object.keys(kept).length) writeFileAtomic(file, JSON.stringify(kept));
    else rmSync(file, { force: true });
    return { status: "cleared", removed, error: null };
  } catch (error) {
    return { status: "failed", removed: [], error: error.message };
  }
}
