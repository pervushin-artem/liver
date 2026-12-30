// Правки server.ts Telegram-плагина Claude, которые грузят модули ядра по пути от лаунчера:
// журнал чужих сообщений, отметка неразрешённых групп, «агент занят» и команда /restart (корень
// правок — console-core/plugin-reply-patch.mjs; карта модулей — docs/ЧАТЫ.md, «Код правки плагина»).
import { applyEdits } from "./plugin-patch-edits.mjs";

// --- Кто писал, кроме владельца ---------------------------------------------------
// Таймер панели, письмо коллеге или расписание Claude Code, заведённые по просьбе участника
// группы, сработали бы позже как поручение владельца. Плагин знает отправителя каждого
// сообщения: сообщение не владельца, прошедшее проверку доступа, он дописывает в подписанный
// журнал агента (console-core/foreign-log.mjs), а таймеры, письма и расписания, заведённые
// вскоре после него, получают пометку «кто был рядом». Это пометка, не запрет: владельцу
// ничего не отказывается. Модуль — по пути от лаунчера (AGENT_CONSOLE_FOREIGN_LOG_MODULE);
// нет его или он сломан — журнала нет, пометок нет, сообщения доходят как всегда.
export const FOREIGN_LOG_MARK = "agent-console: foreign log v1";
const FOREIGN_LOG_EDITS = [
  ["writeFileSync(PID_FILE, String(process.pid))\n", `writeFileSync(PID_FILE, String(process.pid))
// ${FOREIGN_LOG_MARK} (agent-console/console-core/plugin-reply-patch.mjs)
const agentConsoleForeign: any = await (async () => {
  const file = process.env.AGENT_CONSOLE_FOREIGN_LOG_MODULE
  if (!file) return undefined
  try {
    const { pathToFileURL } = await import('node:url')
    const mod = await import(pathToFileURL(file).href)
    return mod.createForeignLog({ stateDir: STATE_DIR, log: (m: string) => process.stderr.write('telegram channel: ' + m + '\\n') })
  } catch (err) {
    process.stderr.write('telegram channel: foreign log is off: ' + err + '\\n')
    return undefined
  }
})()
`],
  ["  const chat_id = String(ctx.chat!.id)\n", `  const chat_id = String(ctx.chat!.id)
  try {
    agentConsoleForeign?.inbound({ chatId: chat_id, chatType: String(ctx.chat?.type ?? ''), chatTitle: String((ctx.chat as any)?.title ?? ''),
      senderId: String(from.id), senderName: String(from.username ?? [from.first_name, from.last_name].filter(Boolean).join(' ')) })
  } catch {}
`],
];

export function applyForeignLogPatch(source) {
  if (source.includes(FOREIGN_LOG_MARK)) return { text: source, state: "already" };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  let out = source;
  for (const [from, to] of FOREIGN_LOG_EDITS) {
    const parts = out.split(from.replaceAll("\n", eol));
    if (parts.length !== 2) return { text: source, state: "no-anchor" };
    out = parts.join(to.replaceAll("\n", eol));
  }
  return { text: out, state: "patched" };
}

// --- Группы, где бот есть, но не разрешены -------------------------------------------
// Сообщение из группы без записи в groups плагин отбрасывает, как всегда, но отмечает группу в
// <каталог состояния>/seen-groups.json (console-core/seen-groups.mjs): веб-панель показывает её в
// карточке доступа, и владелец разрешает её кнопкой — под код 2FA. Модуль — по пути от лаунчера
// (AGENT_CONSOLE_SEEN_GROUPS_MODULE); нет его или он сломан — отметок нет, остальное как всегда.
export const SEEN_GROUPS_MARK = "agent-console: seen groups v1";
const SEEN_GROUPS_EDITS = [
  ["function gate(ctx: Context): GateResult {\n", `// ${SEEN_GROUPS_MARK} (agent-console/console-core/plugin-reply-patch.mjs)
const agentConsoleSeenGroups: any = await (async () => {
  const file = process.env.AGENT_CONSOLE_SEEN_GROUPS_MODULE
  if (!file) return undefined
  try {
    const { pathToFileURL } = await import('node:url')
    return await import(pathToFileURL(file).href)
  } catch (err) {
    process.stderr.write('telegram channel: seen groups are off: ' + err + '\\n')
    return undefined
  }
})()
function gate(ctx: Context): GateResult {
`],
  ["    if (!policy) return { action: 'drop' }\n", `    if (!policy) {
      try {
        agentConsoleSeenGroups?.noteSeenGroup(STATE_DIR, { chatId: groupId, title: String((ctx.chat as any)?.title ?? '') },
          { log: (m: string) => process.stderr.write('telegram channel: ' + m + '\\n') })
      } catch {}
      return { action: 'drop' }
    }
`],
];

export function applySeenGroupsPatch(source) {
  if (source.includes(SEEN_GROUPS_MARK)) return { text: source, state: "already" };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  let out = source;
  for (const [from, to] of SEEN_GROUPS_EDITS) {
    const parts = out.split(from.replaceAll("\n", eol));
    if (parts.length !== 2) return { text: source, state: "no-anchor" };
    out = parts.join(to.replaceAll("\n", eol));
  }
  return { text: out, state: "patched" };
}

// --- Агент занят, человек ждёт ------------------------------------------------------
// Сообщение в личке ждёт дольше двух минут, а агент всё это время в одном ходе и в чат не
// написал — плагин один раз пишет за него с пометкой панели: сообщение получено, агент занят,
// компьютер можно забрать Ctrl+Esc (console-core/busy-notice.mjs; занятость — по снимку
// супервизора, прочитанное посреди хода — отметка MCP-сервера компьютера). Модуль — по пути от
// лаунчера (AGENT_CONSOLE_BUSY_NOTICE_MODULE); нет его или он сломан — плагин работает как прежде.
// Входящее — после проверки доступа и перехвата ответа на запрос разрешения.
export const BUSY_MARK = "agent-console: busy v1";
const BUSY_EDITS = [
  ["let botUsername = ''\n", `let botUsername = ''
// ${BUSY_MARK} (agent-console/console-core/plugin-reply-patch.mjs)
const agentConsoleBusy: any = await (async () => {
  const file = process.env.AGENT_CONSOLE_BUSY_NOTICE_MODULE
  if (!file) return undefined
  try {
    const { pathToFileURL } = await import('node:url')
    const mod = await import(pathToFileURL(file).href)
    return mod.createPluginBusyNotice({ stateDir: STATE_DIR, send: (chatId: string, text: string) => bot.api.sendMessage(chatId, text),
      log: (m: string) => process.stderr.write('telegram channel: ' + m + '\\n') })
  } catch (err) {
    process.stderr.write('telegram channel: busy notice is off: ' + err + '\\n')
    return undefined
  }
})()
bot.api.config.use(async (prev, method, payload, signal) => {
  const res = await prev(method, payload, signal)
  if (res.ok) { try { agentConsoleBusy?.called(method, payload) } catch { /* занятость — подсказка: её сбой ответ не трогает */ } }
  return res
})
`],
  ["  // Typing indicator — signals \"processing\" until we reply (or ~5s elapses).\n", `  try { agentConsoleBusy?.received(ctx.message) } catch { /* занятость — подсказка: её сбой доставку не держит */ }
  // Typing indicator — signals "processing" until we reply (or ~5s elapses).
`],
];

export function applyBusyPatch(source) {
  if (source.includes(BUSY_MARK)) return { text: source, state: "already" };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  let out = source;
  for (const [from, to] of BUSY_EDITS) {
    const parts = out.split(from.replaceAll("\n", eol));
    if (parts.length !== 2) return { text: source, state: "no-anchor" };
    out = parts.join(to.replaceAll("\n", eol));
  }
  return { text: out, state: "patched" };
}

// --- Перезапуск из Telegram ---------------------------------------------------------
// /restart в меню бота у владельца (console-core/telegram-restart.mjs): плагин узнаёт команду
// раньше агента, спрашивает подтверждение кнопками и отдаёт действие «restart» супервизору.
// Агенту команда не доходит — работает и у зависшего. Обработчики стоят перед командами плагина
// и его разбором кнопок: grammy отдаёт обновление первому подходящему. Модуль — по пути от
// лаунчера (AGENT_CONSOLE_RESTART_MODULE); нет его или он сломан — команды нет, плагин как прежде.
export const RESTART_MARK = "agent-console: restart v1";
const RESTART_EDITS = [
  ["bot.command('start', async ctx => {\n", `// ${RESTART_MARK} (agent-console/console-core/plugin-reply-patch.mjs)
const agentConsoleRestart: any = await (async () => {
  const file = process.env.AGENT_CONSOLE_RESTART_MODULE
  if (!file) return undefined
  try {
    const { pathToFileURL } = await import('node:url')
    const mod = await import(pathToFileURL(file).href)
    return mod.createPanelRestart({ stateDir: STATE_DIR, call: (method: string, payload: any) => (bot.api.raw as any)[method](payload),
      log: (m: string) => process.stderr.write('telegram channel: ' + m + '\\n') }) ?? undefined
  } catch (err) {
    process.stderr.write('telegram channel: restart command is off: ' + err + '\\n')
    return undefined
  }
})()
if (agentConsoleRestart) {
  bot.command('restart', async (ctx, next) => {
    // Подпись к файлу с /restart — не команда: файл идёт агенту, как у моста и роутера.
    if (typeof ctx.msg?.text !== 'string') return next()
    try {
      const chat = ctx.chat
      const known = chat?.type === 'private' ? Boolean(dmCommandGate(ctx)) : Boolean(chat && loadAccess().groups[String(chat.id)])
      await agentConsoleRestart.command(ctx.msg, { known })
    } catch (err) {
      process.stderr.write('telegram channel: restart: ' + err + '\\n')
    }
  })
  bot.callbackQuery(/^lvr-restart:/, async ctx => {
    try {
      await agentConsoleRestart.callback(ctx.callbackQuery)
    } catch (err) {
      process.stderr.write('telegram channel: restart: ' + err + '\\n')
    }
  })
  void agentConsoleRestart.menu(['start', 'help', 'status']).catch((err: unknown) => process.stderr.write('telegram channel: restart menu: ' + err + '\\n'))
  void agentConsoleRestart.resume().catch((err: unknown) => process.stderr.write('telegram channel: restart result: ' + err + '\\n'))
}

bot.command('start', async ctx => {
`],
];

export function applyRestartPatch(source) {
  if (source.includes(RESTART_MARK)) return { text: source, state: "already" };
  const text = applyEdits(source, RESTART_EDITS);
  return text === null ? { text: source, state: "no-anchor" } : { text, state: "patched" };
}
