// Правка server.ts официального Telegram-плагина Claude (общий режим). Плагин не наш, и в общем
// режиме сообщения читает он, поэтому панель дописывает в его server.ts цепочку вставок. Лаунчер
// зовёт patchPluginServer перед каждым запуском агента:
// - вставка идемпотентна (у каждой своя метка), обновление плагина в новый каталог версии
//   получит их при следующем запуске; прежняя версия вставки обновляется на месте;
// - якорь не найден (плагин переписали) — эта правка файл не трогает, в строке состояния
//   «no-anchor», и агент работает как раньше, просто без неё.
//
// Этот файл — корень: порядок цепочки (якоря правок перекрываются — каждая ищет текст
// предыдущей), метки с версиями, строка состояния и все имена, которые импортируют лаунчер,
// роутер и тесты. Сами вставки — модулями plugin-patch-*.mjs; карта модулей — docs/ЧАТЫ.md,
// «Код правки плагина».

import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./fsutil.mjs";
import { isMain } from "./platform/is-main.mjs";
import { PATCH_MARK, PATCH_VERSION, applyReplyPatch } from "./plugin-patch-reply.mjs";
import {
  ALBUM_MARK, ANIMATION_MARK, CAPTION_MARK, NOTE_MARK, VIDEO_MARK,
  applyAlbumPatch, applyAnimationPatch, applyCaptionPatch, applyNotePatch, applyVideoPatch,
} from "./plugin-patch-media.mjs";
import { MOTION_MARK, VOICE_MARK, applyMotionPatch, applyVoicePatch } from "./plugin-patch-voice.mjs";
import { PERMISSION_MARK, PERMISSION_OLD, applyPermissionPatch, permissionDictionary } from "./plugin-patch-permission.mjs";
import {
  ALWAYS_LOAD_MARK, ALWAYS_LOAD_TOOLS, CHATLOG_MARK, EDIT_MARK, POLL_MARK,
  applyAlwaysLoadPatch, applyChatLogPatch, applyEditPatch, applyPollPatch,
} from "./plugin-patch-tools.mjs";
import {
  BUSY_MARK, FOREIGN_LOG_MARK, RESTART_MARK, SEEN_GROUPS_MARK, applyBusyPatch, applyForeignLogPatch, applyRestartPatch, applySeenGroupsPatch,
} from "./plugin-patch-panel-modules.mjs";
import { INBOUND_MARK, TEXT_SPLIT_MARK, applyInboundPatch, applyTextSplitPatch, inboundBlock, textModuleIife } from "./plugin-patch-embed.mjs";
import { DELIVERY_MARK, applyDeliveryPatch } from "./plugin-patch-delivery.mjs";
import { ACCESS_MARK, FLOOD_MARK, applyAccessPatch, applyFloodPatch } from "./plugin-patch-bot.mjs";

export {
  PATCH_MARK, PATCH_VERSION, applyReplyPatch,
  ALBUM_MARK, ANIMATION_MARK, CAPTION_MARK, NOTE_MARK, VIDEO_MARK,
  applyAlbumPatch, applyAnimationPatch, applyCaptionPatch, applyNotePatch, applyVideoPatch,
  MOTION_MARK, VOICE_MARK, applyMotionPatch, applyVoicePatch,
  PERMISSION_MARK, PERMISSION_OLD, applyPermissionPatch, permissionDictionary,
  ALWAYS_LOAD_MARK, ALWAYS_LOAD_TOOLS, CHATLOG_MARK, EDIT_MARK, POLL_MARK,
  applyAlwaysLoadPatch, applyChatLogPatch, applyEditPatch, applyPollPatch,
  BUSY_MARK, FOREIGN_LOG_MARK, RESTART_MARK, SEEN_GROUPS_MARK, applyBusyPatch, applyForeignLogPatch, applyRestartPatch, applySeenGroupsPatch,
  INBOUND_MARK, TEXT_SPLIT_MARK, applyInboundPatch, applyTextSplitPatch, inboundBlock, textModuleIife,
  DELIVERY_MARK, applyDeliveryPatch,
  ACCESS_MARK, FLOOD_MARK, applyAccessPatch, applyFloodPatch,
};

/** Все установленные копии server.ts плагина (кеш версий и копия маркетплейса). */
export function pluginServerFiles(home) {
  const base = join(home, ".claude", "plugins");
  const out = [];
  const cache = join(base, "cache", "claude-plugins-official", "telegram");
  if (existsSync(cache)) for (const v of readdirSync(cache)) out.push(join(cache, v, "server.ts"));
  out.push(join(base, "marketplaces", "claude-plugins-official", "external_plugins", "telegram", "server.ts"));
  return out.filter((p) => existsSync(p));
}

/**
 * В файле вставка того же вида, но новее, чем знает этот код (03.12.2026: ветка поставила
 * voice v2, а лаунчер из main не узнал её и вставил свою v1 рядом — плагин перестал
 * собираться, и агенты Claude не получали сообщений). Такую вставку старый код не трогает.
 */
export function hasNewerMark(source, mark) {
  const m = / v(\d+)$/.exec(mark);
  if (!m) return false;
  const family = mark.slice(0, m.index).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...source.matchAll(new RegExp(`${family} v(\\d+)`, "g"))].some((found) => Number(found[1]) > Number(m[1]));
}

const VERSIONED_MARKS = () => [CAPTION_MARK, VIDEO_MARK, NOTE_MARK, ALBUM_MARK, ANIMATION_MARK, DELIVERY_MARK, FLOOD_MARK, ACCESS_MARK, VOICE_MARK, MOTION_MARK, PERMISSION_MARK, CHATLOG_MARK, ALWAYS_LOAD_MARK, EDIT_MARK, POLL_MARK, FOREIGN_LOG_MARK, SEEN_GROUPS_MARK, BUSY_MARK, RESTART_MARK];

/** Одно и то же имя объявлено дважды — файл не соберётся. */
export function duplicateDeclarations(source) {
  const names = [...source.matchAll(/^\s*(?:const|let|function)\s+(agentConsole\w*)/gm)].map((m) => m[1]);
  return [...new Set(names.filter((name, i) => names.indexOf(name) !== i))];
}

// Каждая копия плагина — отдельно: не вышло записать одну (на Windows файл держит, например,
// антивирус и после всех повторов) — остальные копии всё равно дополняются, а про эту
// возвращается «error», и агент работает на прежней правке (27.12.2026).
export function patchPluginServer(home, { write = writeFileAtomic } = {}) {
  return pluginServerFiles(home).map((file) => {
    try { return patchOne(file, write); }
    catch (error) { return { file, state: `error: ${error?.code || error?.message || error} — файл не изменён` }; }
  });
}

/**
 * Цепочка вставок: [имя в строке состояния, правка]. Порядок важен: якоря перекрываются, каждая
 * ищет текст предыдущей (text split — после caption: меняет строку вызова chunk(), её якорь).
 */
export const PLUGIN_PATCHES = Object.freeze([
  ["reply context", applyReplyPatch], ["caption", applyCaptionPatch], ["video", applyVideoPatch], ["videonote", applyNotePatch],
  ["album", applyAlbumPatch], ["animation", applyAnimationPatch], ["delivery", applyDeliveryPatch], ["flood", applyFloodPatch],
  ["access", applyAccessPatch], ["inbound", applyInboundPatch], ["voice", applyVoicePatch], ["motion", applyMotionPatch],
  ["permission", applyPermissionPatch], ["chat log", applyChatLogPatch], ["always load", applyAlwaysLoadPatch], ["edit", applyEditPatch],
  ["poll", applyPollPatch], ["foreign log", applyForeignLogPatch], ["seen groups", applySeenGroupsPatch], ["busy", applyBusyPatch],
  ["text split", applyTextSplitPatch], ["restart", applyRestartPatch],
]);

/** Все вставки цепочки по порядку: { text, states: [[имя, состояние]] }. */
export function applyPluginPatches(source, patches = PLUGIN_PATCHES) {
  let text = source;
  const states = patches.map(([name, apply]) => {
    const result = apply(text);
    text = result.text;
    return [name, result.state];
  });
  return { text, states };
}

function patchOne(file, write) {
  const source = readFileSync(file, "utf8");
  const newer = VERSIONED_MARKS().filter((mark) => hasNewerMark(source, mark));
  if (newer.length) return { file, state: `newer: в файле вставки новее этой версии панели (${newer.join(", ")}) — не трогаю` };
  const { text, states } = applyPluginPatches(source);
  // Последняя страховка: правка, после которой плагин не соберётся, не записывается.
  const twice = duplicateDeclarations(text).filter((name) => !duplicateDeclarations(source).includes(name));
  if (twice.length) return { file, state: `conflict: правка объявила бы дважды ${twice.join(", ")} — файл не изменён` };
  if (text !== source) write(file, text);
  // Первым, без имени, — состояние reply context.
  return { file, state: states.map(([name, state], i) => (i ? `${name} ${state}` : state)).join(", ") };
}

// node console-core/plugin-reply-patch.mjs — то же из командной строки (зовёт лаунчер).
// Сравнивается полный путь, а не конец имени: у теста test-plugin-reply-patch.mjs конец тот
// же, и простой import в тесте правил настоящий плагин на машине (30.11.2026).
const realPath = (path) => { try { return realpathSync.native(path); } catch { return null; } };
if (isMain(import.meta.url)) {
  // AGENT_CONSOLE_PLUGIN_HOME — где искать плагин: тесты лаунчера уводят правку от
  // настоящего плагина владельца (до 03.12.2026 Test-AgentConfig.ps1 правил его копией из
  // ветки, ещё не прошедшей проверки).
  for (const r of patchPluginServer(process.env.AGENT_CONSOLE_PLUGIN_HOME || process.env.USERPROFILE || process.env.HOME || "")) {
    console.log(`${r.state}\t${r.file}`);
  }
}
