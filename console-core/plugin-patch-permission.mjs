// Правка запроса разрешения в server.ts Telegram-плагина Claude: язык панели, срок ответа и
// обновление прежних вставок v1…v5 (корень правок — console-core/plugin-reply-patch.mjs;
// карта модулей — docs/ЧАТЫ.md, «Код правки плагина»).

import { availableLanguages, translator } from "./i18n.mjs";
import { describePermission } from "./permission-summary.mjs";
import { serviceText } from "./service-text.mjs";
import { applyEdits } from "./plugin-patch-edits.mjs";
import { textModuleIife } from "./plugin-patch-embed.mjs";

// --- Запрос разрешения: на языке панели и со сроком ответа -----------------------
// Запрос разрешения плагин слал по-английски одной строкой «Permission: Grep» — непонятно,
// о чём он, — и ждал сколько угодно: ночью агент простоял 7,5 часа, пока владелец спал
// (03.12.2026). Правка:
// - сообщение на языке панели (AGENT_CONSOLE_LANG ставит лаунчер; словарь —
//   locales/<язык>/permission.json, вшивается в плагин при правке): что агент хочет
//   сделать (описание от Claude Code) и что будет без ответа; кнопки «Подробнее»,
//   «Разрешить», «Отказать»;
// - нет ответа за 10 минут (AGENT_CONSOLE_PERMISSION_TIMEOUT_MS) — плагин закрывает запрос
//   сам. Текст отказа канал не передаёт, поэтому памятка агента (agent-guide.md) объясняет:
//   отказ без ответа в чате — это «нет ответа оператора», а не «нет»; агент продолжает
//   другими задачами и спрашивает снова сообщением. Кнопки в чате меняются на пояснение.
//   Ответ текстом «yes xxxxx» снимает запрос из ожидания, как и кнопка.
// Так же поступает роутер чатов (claude-router/permission-relay.mjs).
// v4 (04.12.2026): вместо английского описания инструмента — строка человеческими словами,
// что агент хочет сделать и почему спрашивает (console-core/permission-summary.mjs, функция
// вшивается текстом). Владелец: «эти окна должны объяснять, что ты делаешь и почему возник
// такой вопрос». Имя инструмента — последней строкой, параметры — по «Подробнее».
// v5 (26.12.2026): заголовок вопроса — с пометкой «⚙️ Панель:» (console-core/service-text.mjs):
// вопрос пишет панель, а не агент, и человек должен это видеть. Код вставки тот же, что у v4,
// поэтому v4 обновляется на месте: метка и строка вшитого словаря (upgradeInPlace).
// v6 (28.12.2026): строки вопроса обрезаются clipText ядра (console-core/telegram-text.mjs,
// вшивается рядом текстом): прежняя обрезка могла разрезать эмодзи, и Telegram отклонял
// вопрос целиком. v4 и v5 обновляются на месте: вшитые функции вопроса заменяются нынешними.
export const PERMISSION_MARK = "agent-console: permission v6";
const PERMISSION_V5_MARK = "agent-console: permission v5";
const PERMISSION_V4_MARK = "agent-console: permission v4";
const PERMISSION_V3_MARK = "agent-console: permission v3";
const PERMISSION_KEYS = ["title", "action", "reason", "tool_line", "no_answer_hint", "timeout_note", "more", "allow", "deny", "allowed", "denied", "closed", "params",
  "here", "do_command", "do_read", "do_write", "do_edit", "do_grep", "do_glob", "do_fetch", "do_search", "do_agent", "do_mcp", "do_other",
  "why_command", "why_edit", "why_network", "why_rules", "why_outside"];

/** Словарь вопроса о разрешении для плагина: { ru: {...}, en: {...} } из locales. Заголовок — с пометкой панели. */
export function permissionDictionary() {
  const out = {};
  for (const { id } of availableLanguages()) {
    const t = translator(id);
    out[id] = Object.fromEntries(PERMISSION_KEYS.map((k) => [k, k === "title" ? serviceText(t("permission.title"), t) : t(`permission.${k}`)]));
  }
  return out;
}

const T = (key, params = "") => `\${agentConsolePermT('${key}'${params ? `, ${params}` : ""})}`;

/** Начало вставки: словарь, переводчик и срок — общие у v3 и v4. */
const permissionHead = (mark, dictionary) => `const pendingPermissions = new Map<string, { tool_name: string; description: string; input_preview: string }>()
// ${mark} (agent-console/console-core/plugin-reply-patch.mjs)
const agentConsolePermDict: Record<string, Record<string, string>> = ${JSON.stringify(dictionary)}
const agentConsolePermT = (key: string, params: Record<string, string | number> = {}): string => {
  const d = agentConsolePermDict[process.env.AGENT_CONSOLE_LANG ?? ''] ?? agentConsolePermDict.en ?? {}
  return String(d[key] ?? key).replace(/\\{(\\w+)\\}/g, (m, k) => (k in params ? String(params[k]) : m))
}
const agentConsolePermMs = Number(process.env.AGENT_CONSOLE_PERMISSION_TIMEOUT_MS) || 600000
const agentConsolePermMinutes = Math.max(1, Math.round(agentConsolePermMs / 60000))
`;

const permissionTimer = (message) => `    pendingPermissions.set(request_id, { tool_name, description, input_preview })
    const agentConsolePermSent: Array<[string, number]> = []
    const agentConsolePermTimer = setTimeout(() => {
      if (!pendingPermissions.has(request_id)) return
      pendingPermissions.delete(request_id)
      void mcp.notification({ method: 'notifications/claude/channel/permission', params: { request_id, behavior: 'deny' } })
      for (const [chat, id] of agentConsolePermSent) {
        void bot.api.editMessageText(chat, id, \`${message}\`).catch(() => {})
      }
    }, agentConsolePermMs)
    ;(agentConsolePermTimer as { unref?: () => void }).unref?.()
`;

const PERMISSION_COMMON_EDITS = [
  ["      void bot.api.sendMessage(chat_id, text, { reply_markup: keyboard }).catch(e => {\n",
    "      void bot.api.sendMessage(chat_id, text, { reply_markup: keyboard }).then(m => { agentConsolePermSent.push([chat_id, m.message_id]) }).catch(e => {\n"],
  ["  if (permMatch) {\n",
    "  if (permMatch) {\n    pendingPermissions.delete(permMatch[2]!.toLowerCase())\n"],
];
const PERMISSION_BUTTON_EDITS = [
  ["      .text('See more', `perm:more:${request_id}`)\n      .text('✅ Allow', `perm:allow:${request_id}`)\n      .text('❌ Deny', `perm:deny:${request_id}`)\n",
    "      .text(agentConsolePermT('more'), `perm:more:${request_id}`)\n      .text(agentConsolePermT('allow'), `perm:allow:${request_id}`)\n      .text(agentConsolePermT('deny'), `perm:deny:${request_id}`)\n"],
  ["      .text('✅ Allow', `perm:allow:${request_id}`)\n      .text('❌ Deny', `perm:deny:${request_id}`)\n    await ctx.editMessageText(expanded",
    "      .text(agentConsolePermT('allow'), `perm:allow:${request_id}`)\n      .text(agentConsolePermT('deny'), `perm:deny:${request_id}`)\n    await ctx.editMessageText(expanded"],
  ["      await ctx.answerCallbackQuery({ text: 'Details no longer available.' }).catch(() => {})\n",
    "      await ctx.answerCallbackQuery({ text: agentConsolePermT('closed') }).catch(() => {})\n"],
  ["  const label = behavior === 'allow' ? '✅ Allowed' : '❌ Denied'\n",
    "  const label = behavior === 'allow' ? agentConsolePermT('allowed') : agentConsolePermT('denied')\n"],
];

// Текст функции — с концами строк LF, как в репозитории: при выписке с CRLF (Windows) вставка
// иначе несла бы \r\n внутрь файла плагина с LF, и следующие правки ошибались бы в концах строк.
// Функции вопроса: описание действия, обрезка ядра и текст вопроса. Кончается строкой «}»
// функции agentConsolePermText — по ней upgradeInPlace находит конец прежней вставки.
const DESCRIBE_HEAD = "const agentConsoleDescribe = ";
const PERM_TEXT_HEAD = "const agentConsolePermText = ";
function permissionSummary() {
  return DESCRIBE_HEAD + describePermission.toString().replaceAll("\r\n", "\n") + "\n"
    + textModuleIife("agentConsolePermClip") + "\n"
    + "const agentConsolePermDirs = [process.env.AGENT_PROJECT_DIR, process.env.AGENT_PROJECT_DATA_DIR].filter(Boolean) as string[]\n"
    + PERM_TEXT_HEAD + "(tool_name: string, input_preview: string): string => {\n"
    + "  const s = agentConsoleDescribe(tool_name, input_preview, agentConsolePermDirs, agentConsolePermT, agentConsolePermClip.clipText)\n"
    + "  return [agentConsolePermT('title'), agentConsolePermT('action', { action: s.action }), agentConsolePermT('reason', { reason: s.reason }), agentConsolePermT('tool_line', { tool: tool_name })].join('\\n')\n"
    + "}\n";
}

function permissionEdits(dictionary) {
  const summary = permissionSummary();
  return [
    ["const pendingPermissions = new Map<string, { tool_name: string; description: string; input_preview: string }>()\n",
      permissionHead(PERMISSION_MARK, dictionary) + summary],
    ["    pendingPermissions.set(request_id, { tool_name, description, input_preview })\n",
      permissionTimer(`\${agentConsolePermText(tool_name, input_preview)}\\n\\n${T("timeout_note", "{ minutes: agentConsolePermMinutes }")}`)],
    ...PERMISSION_COMMON_EDITS,
    ["    const text = `🔐 Permission: ${tool_name}`\n",
      `    const text = \`\${agentConsolePermText(tool_name, input_preview)}\\n\\n${T("no_answer_hint", "{ minutes: agentConsolePermMinutes }")}\`\n`],
    PERMISSION_BUTTON_EDITS[0],
    PERMISSION_BUTTON_EDITS[1],
    ["      `🔐 Permission: ${tool_name}\\n\\n` +\n",
      "      `${agentConsolePermText(tool_name, input_preview)}\\n\\n` +\n"],
    ["      `tool_name: ${tool_name}\\n` +\n      `description: ${description}\\n` +\n      `input_preview:\\n${prettyInput}`\n",
      `      \`${T("params")}:\\n\${prettyInput}\`\n`],
    PERMISSION_BUTTON_EDITS[2],
    PERMISSION_BUTTON_EDITS[3],
  ];
}

// Третья версия вставки (03.12.2026): описание инструмента от Claude Code. Снимается перед
// новой; словарь в ней — тот, что был вшит при правке: он и берётся из самого плагина.
function permissionEditsV3(dictionary) {
  return [
    ["const pendingPermissions = new Map<string, { tool_name: string; description: string; input_preview: string }>()\n",
      permissionHead(PERMISSION_V3_MARK, dictionary)],
    ["    pendingPermissions.set(request_id, { tool_name, description, input_preview })\n",
      permissionTimer(`${T("title", "{ tool: tool_name }")}\\n\${description.slice(0, 500)}\\n\\n${T("timeout_note", "{ minutes: agentConsolePermMinutes }")}`)],
    ...PERMISSION_COMMON_EDITS,
    ["    const text = `🔐 Permission: ${tool_name}`\n",
      `    const text = \`${T("title", "{ tool: tool_name }")}\\n\${description.slice(0, 500)}\\n\\n${T("no_answer_hint", "{ minutes: agentConsolePermMinutes }")}\`\n`],
    PERMISSION_BUTTON_EDITS[0],
    PERMISSION_BUTTON_EDITS[1],
    ["      `🔐 Permission: ${tool_name}\\n\\n` +\n",
      `      \`${T("title", "{ tool: tool_name }")}\\n\\n\` +\n`],
    ["      `tool_name: ${tool_name}\\n` +\n      `description: ${description}\\n` +\n      `input_preview:\\n${prettyInput}`\n",
      `      \`${T("tool")}: \${tool_name}\\n\` +\n      \`${T("what")}: \${description}\\n\` +\n      \`${T("params")}:\\n\${prettyInput}\`\n`],
    PERMISSION_BUTTON_EDITS[2],
    PERMISSION_BUTTON_EDITS[3],
  ];
}
/** Словарь, вшитый в плагин прежней вставкой; нет — нынешний. */
function embeddedDictionary(source) {
  const m = /const agentConsolePermDict: Record<string, Record<string, string>> = (.*)\r?\n/.exec(source);
  try { return m ? JSON.parse(m[1]) : permissionDictionary(); } catch { return permissionDictionary(); }
}

// Вторая версия вставки (03.12.2026, только по-русски): снимается перед новой.
const PERMISSION_V2_MARK = "agent-console: permission v2";
const PERMISSION_TITLE = "🔐 Агент просит разрешение: ";
const PERMISSION_TIMEOUT_NOTE = "⏱ Ответа не было 10 минут: агенту передано «нет ответа оператора», он продолжает другими задачами и спросит снова в чате.";

const PERMISSION_V2_EDITS = [
  ["    pendingPermissions.set(request_id, { tool_name, description, input_preview })\n",
    `    pendingPermissions.set(request_id, { tool_name, description, input_preview })
    // ${PERMISSION_V2_MARK} (agent-console/console-core/plugin-reply-patch.mjs)
    const agentConsolePermSent: Array<[string, number]> = []
    const agentConsolePermTimer = setTimeout(() => {
      if (!pendingPermissions.has(request_id)) return
      pendingPermissions.delete(request_id)
      void mcp.notification({ method: 'notifications/claude/channel/permission', params: { request_id, behavior: 'deny' } })
      for (const [chat, id] of agentConsolePermSent) {
        void bot.api.editMessageText(chat, id, \`${PERMISSION_TITLE}\${tool_name}\\n\${description.slice(0, 500)}\\n\\n${PERMISSION_TIMEOUT_NOTE}\`).catch(() => {})
      }
    }, Number(process.env.AGENT_CONSOLE_PERMISSION_TIMEOUT_MS) || 600000)
    ;(agentConsolePermTimer as { unref?: () => void }).unref?.()
`],
  ["      void bot.api.sendMessage(chat_id, text, { reply_markup: keyboard }).catch(e => {\n",
    "      void bot.api.sendMessage(chat_id, text, { reply_markup: keyboard }).then(m => { agentConsolePermSent.push([chat_id, m.message_id]) }).catch(e => {\n"],
  ["  if (permMatch) {\n",
    "  if (permMatch) {\n    pendingPermissions.delete(permMatch[2]!.toLowerCase())\n"],
  ["    const text = `🔐 Permission: ${tool_name}`\n",
    `    const text = \`${PERMISSION_TITLE}\${tool_name}\\n\${description.slice(0, 500)}\\n\\nНет ответа 10 минут — агент продолжит другими задачами.\`\n`],
  ["      .text('See more', `perm:more:${request_id}`)\n      .text('✅ Allow', `perm:allow:${request_id}`)\n      .text('❌ Deny', `perm:deny:${request_id}`)\n",
    "      .text('Подробнее', `perm:more:${request_id}`)\n      .text('✅ Разрешить', `perm:allow:${request_id}`)\n      .text('❌ Отказать', `perm:deny:${request_id}`)\n"],
  ["      .text('✅ Allow', `perm:allow:${request_id}`)\n      .text('❌ Deny', `perm:deny:${request_id}`)\n    await ctx.editMessageText(expanded",
    "      .text('✅ Разрешить', `perm:allow:${request_id}`)\n      .text('❌ Отказать', `perm:deny:${request_id}`)\n    await ctx.editMessageText(expanded"],
  ["      `🔐 Permission: ${tool_name}\\n\\n` +\n",
    `      \`${PERMISSION_TITLE}\${tool_name}\\n\\n\` +\n`],
  ["      `tool_name: ${tool_name}\\n` +\n      `description: ${description}\\n` +\n      `input_preview:\\n${prettyInput}`\n",
    "      `Инструмент: ${tool_name}\\n` +\n      `Что делает: ${description}\\n` +\n      `Параметры:\\n${prettyInput}`\n"],
  ["      await ctx.answerCallbackQuery({ text: 'Details no longer available.' }).catch(() => {})\n",
    "      await ctx.answerCallbackQuery({ text: 'Запрос уже закрыт.' }).catch(() => {})\n"],
  ["  const label = behavior === 'allow' ? '✅ Allowed' : '❌ Denied'\n",
    "  const label = behavior === 'allow' ? '✅ Разрешено' : '❌ Отказано'\n"],
];

// Первая версия вставки (03.12.2026, только срок ответа, английские кнопки) успела попасть
// в плагин: перед новой она снимается — каждая её правка заменяется обратно на исходный текст.
const PERMISSION_V1_MARK = "agent-console: permission timeout v1";
const PERMISSION_V1_EDITS = [
  ["    pendingPermissions.set(request_id, { tool_name, description, input_preview })\n",
    `    pendingPermissions.set(request_id, { tool_name, description, input_preview })
    // ${PERMISSION_V1_MARK} (agent-console/console-core/plugin-reply-patch.mjs)
    const agentConsolePermSent: Array<[string, number]> = []
    const agentConsolePermTimer = setTimeout(() => {
      if (!pendingPermissions.has(request_id)) return
      pendingPermissions.delete(request_id)
      void mcp.notification({ method: 'notifications/claude/channel/permission', params: { request_id, behavior: 'deny' } })
      for (const [chat, id] of agentConsolePermSent) {
        void bot.api.editMessageText(chat, id, \`🔐 Permission: \${tool_name}\\n\\n⏱ Ответа оператора не было 10 минут: агенту передано «нет ответа оператора», он продолжает другими задачами и спросит снова в чате.\`).catch(() => {})
      }
    }, Number(process.env.AGENT_CONSOLE_PERMISSION_TIMEOUT_MS) || 600000)
    ;(agentConsolePermTimer as { unref?: () => void }).unref?.()
`],
  PERMISSION_V2_EDITS[1],
  PERMISSION_V2_EDITS[2],
];

// v4 и v5 → нынешняя: остальной код вставки тот же — меняются метка, строка словаря и функции
// вопроса (от DESCRIBE_HEAD до конца agentConsolePermText). Снимать вставку целиком правками
// назад нельзя надёжно: в v4 текст describePermission мог попасть с CRLF (выписка на Windows),
// поэтому функции находятся по началу и концу, а не по тексту.
const DICT_LINE = /(const agentConsolePermDict: Record<string, Record<string, string>> = ).*/g;
/** Где в файле функции вопроса: [начало, конец) или null, если их не одна или вид чужой. */
function summarySpan(source) {
  const start = source.indexOf(DESCRIBE_HEAD);
  if (start < 0 || source.indexOf(DESCRIBE_HEAD, start + 1) >= 0) return null;
  const textAt = source.indexOf(PERM_TEXT_HEAD, start);
  if (textAt < 0) return null;
  // Конец строк — любой: в v4 текст describePermission мог прийти с CRLF в файл с LF.
  const close = /\r?\n\}\r?\n/.exec(source.slice(textAt));
  if (!close || !source.slice(start, textAt).includes("const agentConsolePermDirs") || source.slice(textAt, textAt + close.index).split("\n").length > 4) return null;
  return [start, textAt + close.index + close[0].length];
}

/** Функции вопроса — нынешние (с концами строк файла); null — их не найти. */
function withCurrentSummary(source) {
  const span = summarySpan(source);
  if (!span) return null;
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  return source.slice(0, span[0]) + permissionSummary().replaceAll("\n", eol) + source.slice(span[1]);
}

function upgradeInPlace(source, oldMark, dictionary) {
  if (source.split(oldMark).length !== 2 || [...source.matchAll(DICT_LINE)].length !== 1) return null;
  const text = withCurrentSummary(source);
  if (text === null) return null;
  return text.replace(oldMark, PERMISSION_MARK).replace(DICT_LINE, (_, head) => head + JSON.stringify(dictionary));
}

/** Прежние версии вставки, новые первыми: [метка, правки или (плагин) => правки]. Тесты собирают из них старый плагин. */
export const PERMISSION_OLD = [[PERMISSION_V3_MARK, (source) => permissionEditsV3(embeddedDictionary(source))], [PERMISSION_V2_MARK, PERMISSION_V2_EDITS], [PERMISSION_V1_MARK, PERMISSION_V1_EDITS]];

/**
 * Запрос разрешения на языке панели и со сроком ответа. Прежняя версия вставки снимается
 * (её правки заменяются обратно на исходный текст), затем ставится новая. dictionary —
 * тексты по языкам (permissionDictionary), в тестах — свои.
 */
export function applyPermissionPatch(source, { dictionary = permissionDictionary() } = {}) {
  if (source.includes(PERMISSION_MARK)) {
    // Метка та же, а модуль ядра (обрезка) или describePermission изменились — функции вопроса
    // заменяются: иначе в плагине остались бы две разные копии ядра.
    const text = withCurrentSummary(source);
    if (text === null) return { text: source, state: "no-anchor" };
    return { text, state: text === source ? "already" : "updated" };
  }
  const inPlace = [PERMISSION_V5_MARK, PERMISSION_V4_MARK].find((mark) => source.includes(mark));
  if (inPlace) {
    const text = upgradeInPlace(source, inPlace, dictionary);
    return text === null ? { text: source, state: "no-anchor" } : { text, state: "updated" };
  }
  let base = source;
  for (const [mark, edits] of PERMISSION_OLD) {
    if (!base.includes(mark)) continue;
    base = applyEdits(base, typeof edits === "function" ? edits(base) : edits, { reverse: true });
    if (base === null) return { text: source, state: "no-anchor" };
  }
  const out = applyEdits(base, permissionEdits(dictionary));
  if (out === null) return { text: source, state: "no-anchor" };
  return { text: out, state: base === source ? "patched" : "updated" };
}
