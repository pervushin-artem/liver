// Настройки моста Codex при запуске: токен и доступ, пути состояния, модель, песочница, изоляция, движок; неверное — отказ запуска с причиной.
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chatLogFile, createChatLog } from "../console-core/chat-log.mjs";
import { normalizeChatRouting } from "../console-core/config.mjs";
import { engineOf } from "../console-core/engines.mjs";
import { bundledCodexPath } from "../console-core/platform/codex-binary.mjs";
import { ScheduleStore } from "../console-core/schedule-store.mjs";
import { STOP_REQUEST_FILE } from "../console-core/stop-request.mjs";
import { createRestartPlan, parseRequestTimeout, parseRestartDelays } from "./app-server-restart.mjs";
import { attachLogFile } from "./bridge-log.mjs";
import { takeApprovedAccess, takeApprovedChats, takeBotToken } from "./child-env.mjs";
import { parsePermissions } from "./sandbox-profile.mjs";
import { createAccessGate } from "./telegram-access.mjs";
import { mirrorUsage } from "./usage-mirror.mjs";

export const EFFORT_LADDER = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

/** Настройки из окружения процесса; неверные — исключение с причиной (мост не стартует). Токен и списки доступа из окружения забираются. */
export async function readBridgeConfig() {

  // Первым делом: дальше мост запускает программы, и токен не должен им достаться.
  const token = takeBotToken();
  const approvedAccess = takeApprovedAccess();
  // Профили чатов «сессии на чат» (chats.json), сверенные лаунчером под 2FA.
  const approvedChats = takeApprovedChats();
  const appDir = dirname(fileURLToPath(import.meta.url));
  // Журнал ошибок агента (launch.log в каталоге агента реестра): окно вкладки
  // показывает ход работы, но закрывается вместе с мостом, и причина падения
  // иначе пропадала бы вместе с ним.
  if (process.env.CODEX_TELEGRAM_LOG_FILE?.trim()) attachLogFile(process.env.CODEX_TELEGRAM_LOG_FILE.trim());
  // Кому мост пишет сам (отчёты планировщика). Кого он СЛУШАЕТ — решает accessGate:
  // у агента реестра — access.json, перечитываемый на каждом сообщении.
  const accessFile = process.env.CODEX_TELEGRAM_ACCESS_FILE?.trim() ?? "";
  const accessStatic = process.env.CODEX_TELEGRAM_ACCESS_STATIC?.trim() === "1";
  const accessGate = createAccessGate({
    accessFile,
    approved: approvedAccess,
    fallbackUserId: process.env.TELEGRAM_ALLOWED_USER_ID?.trim() ?? "",
    log: (message) => console.warn(`[access] ${message}`),
    staticMode: accessStatic,
    // Слабая модель (engines.json, trust weak): группа, где писать может любой, ей не достаётся.
    openGroups: engineOf(process.env.CODEX_TELEGRAM_ENGINE?.trim() || "codex").trust !== "weak",
  });
  // Адресат в группе и сторож петли — как у агента Claude (реестр, chatRouting; лаунчер кладёт его
  // сюда целиком). Нет переменной или она испорчена — умолчания: отвечать могут все, петля по умолчанию.
  const chatRouting = (() => {
    try { return normalizeChatRouting(JSON.parse(process.env.CODEX_TELEGRAM_CHAT_ROUTING || "{}")); }
    catch { console.warn("[группы] CODEX_TELEGRAM_CHAT_ROUTING не разобран — умолчания"); return normalizeChatRouting({}); }
  })();
  // При 2FA — только из сверенного списка: переменную лаунчер взял из файла уже после сверки.
  const allowedUserId = (accessStatic && accessFile ? "" : process.env.TELEGRAM_ALLOWED_USER_ID?.trim()) || accessGate.primaryUserId();
  const workspace = resolve(process.env.CODEX_TELEGRAM_WORKSPACE ?? process.cwd());
  const stateDir = resolve(process.env.CODEX_TELEGRAM_STATE_DIR ?? join(appDir, "state"));
  const stateFile = join(stateDir, "state.json");
  // Переписка чата глазами человека (console-core/chat-log.mjs): обе стороны, для TelegramChatHistory.
  const chatLog = createChatLog({ fileFor: (id) => chatLogFile(stateDir, id), log: (text) => console.warn(text) });
  // Планировщик пробуждений: расписание ведёт сам агент через MCP-инструменты
  // (schedule-mcp.mjs), а БУДИТ его этот мост — он единственный, кто умеет открыть
  // новый ход. Без этой связки инструменты записывали бы расписание, по которому
  // никто не приходит: ровно та «защита, которая не защищает».
  const scheduleStore = new ScheduleStore(stateDir);
  const scheduleOwner = process.env.CODEX_AGENT_OWNER || basename(stateDir);
  const scheduleTimezone = process.env.CODEX_AGENT_TIMEZONE || "Europe/Moscow";

  const pidFile = join(stateDir, "bridge.pid");
  const stopRequestFile = join(stateDir, STOP_REQUEST_FILE);
  const inboxDir = join(stateDir, "inbox");
  const outboxDir = join(stateDir, "outbox");
  // Картинки, которые сохраняет сам мост. Не в outbox: туда пишет агент (state-safety.mjs).
  const imagesDir = join(stateDir, "images");
  const model = process.env.CODEX_TELEGRAM_MODEL?.trim() || "gpt-6.2-sol";
  const effort = process.env.CODEX_TELEGRAM_EFFORT?.trim() || "high";
  const roleFile = process.env.CODEX_TELEGRAM_ROLE_FILE?.trim();
  const agentName = process.env.CODEX_TELEGRAM_AGENT_NAME?.trim() || "Codex Telegram";
  const sandbox = process.env.CODEX_TELEGRAM_SANDBOX?.trim() || "workspace-write";
  const approvalPolicy = process.env.CODEX_TELEGRAM_APPROVAL_POLICY?.trim() || "never";
  const networkAccess = process.env.CODEX_TELEGRAM_NETWORK_ACCESS?.trim().toLowerCase() === "true";
  // Изоляция проектов (агент реестра, см. sandbox-profile.mjs): именованный профиль
  // прав вместо sandbox/sandboxPolicy. Нет переменной — прежнее поведение.
  const permissions = parsePermissions(process.env.CODEX_TELEGRAM_PERMISSIONS);
  // Дополнительные папки на запись для workspace-write без профиля (папка данных
  // проекта). Из служебной папки на запись доступен только outbox.
  // Снимок расхода подписки в каталоге консоли (его даёт лаунчер). Песочница туда
  // не пускает, поэтому перед каждым ходом мост кладёт копию в свой state\usage
  // (usage-mirror.mjs), и команда расхода в памятке агента читает её.
  const usageSource = process.env.CODEX_TELEGRAM_USAGE_SOURCE?.trim() ?? "";
  function refreshUsageMirror() {
    if (!usageSource) return;
    const result = mirrorUsage(usageSource, stateDir);
    if (result.outcome === "failed") console.warn(`[usage] копия расхода подписки не обновлена: ${result.error}`);
  }

  const extraWritableRoots = (() => {
    const raw = process.env.CODEX_TELEGRAM_WRITABLE_ROOTS?.trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.some((p) => typeof p !== "string" || !isAbsolute(p))) {
      throw new Error("CODEX_TELEGRAM_WRITABLE_ROOTS: ожидается JSON-массив абсолютных путей");
    }
    return parsed.map((p) => resolve(p));
  })();
  const userProfile = process.env.USERPROFILE ?? homedir();
  const generatedImagesRoot = resolve(join(userProfile, ".codex", "generated_images"));
  const codexExecutable = process.env.CODEX_CLI_PATH?.trim() || bundledCodexPath();
  // app-server завершился сам — подъём с паузами и пределом (app-server-restart.mjs); запрос без
  // ответа отклоняется через requestTimeoutMs. Переменные — для проверок с короткими сроками.
  const restartPlan = createRestartPlan({ delays: parseRestartDelays(process.env.AGENT_CONSOLE_APPSERVER_RESTART_MS) });
  const requestTimeoutMs = parseRequestTimeout(process.env.AGENT_CONSOLE_APPSERVER_TIMEOUT_MS);
  // Подъём: timer — ждёт паузы, running — идёт попытка, gaveUp — попытки кончились (до нового
  // сообщения человека).
  // isolationNoticed — владельцу уже сказано, что изоляция при подъёме не подтвердилась.
  const restart = { timer: null, running: false, gaveUp: false, isolationNoticed: false };


  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is required");
  // Агент только для групп (личка пуста) поднимается, как агент Claude с тем же access.json: отчёты
  // моста владельцу тогда — только в журнал. Ни лички, ни групп — слушать некого.
  if (!allowedUserId && !accessGate.groupIds().length) throw new Error("TELEGRAM_ALLOWED_USER_ID is required (or a group in access.json)");
  if (!["read-only", "workspace-write", "danger-full-access"].includes(sandbox)) {
    throw new Error(`Unsupported CODEX_TELEGRAM_SANDBOX: ${sandbox}`);
  }
  if (!["untrusted", "on-request", "never"].includes(approvalPolicy)) {
    throw new Error(`Unsupported CODEX_TELEGRAM_APPROVAL_POLICY: ${approvalPolicy}`);
  }
  if (permissions && sandbox === "danger-full-access") {
    throw new Error("профиль изоляции несовместим с danger-full-access: без песочницы его некому применять");
  }

  // Лестница усилия рассуждения, которую отдаёт сам Codex: `model/list` возвращает
  // supportedReasoningEfforts для каждой модели. У gpt-5.6-sol и gpt-6.2-sol это low → medium →
  // high → xhigh → max → ultra. Верхняя ступень `ultra` — не значение API: сервер
  // принимает только none…max (проверено отказом на заведомо неверном значении,
  // 19.08.2026), а `ultra` Codex разворачивает у себя в максимальную глубину плюс
  // автоматическое делегирование подзадач.
  if (!EFFORT_LADDER.includes(effort)) {
    throw new Error(`Unsupported CODEX_TELEGRAM_EFFORT: ${effort}`);
  }

  // Движок под мостом (таблица движков): codex — модели OpenAI, local — модель на этой машине за
  // шлюзом сервера моделей (local-model.mjs). Модули локальной модели грузятся только для local:
  // у агента Codex мост тот же, что был.
  const engineCaps = engineOf(process.env.CODEX_TELEGRAM_ENGINE?.trim() || "codex");
  if (engineCaps.harness !== "codex") throw new Error(`движок ${engineCaps.id} работает не под мостом Codex`);
  const localModel = engineCaps.modelServer ? await import("./local-model.mjs") : null;
  // Урезанная сборка (слабая локальная модель) или полная (DeepSeek): инструменты, памятка, промпт.
  const slimProfile = engineCaps.toolProfile === "slim";
  const localServer = engineCaps.modelServer ? await import("../console-core/model-server/index.mjs") : null;
  // Без песочницы агента на слабой модели не поднимаем: её команды исполнились бы с правами владельца.
  if (localModel && sandbox === "danger-full-access") throw new Error("агент на локальной модели без песочницы (danger-full-access) не запускается");
  const localAgentId = process.env.AGENT_CONSOLE_AGENT_ID?.trim() || process.env.CODEX_AGENT_OWNER?.trim() || "";
  // Ключ к шлюзу — только здесь, в памяти, и в окружении app-server (local-model.mjs).
  const local = { port: null, key: null, keyStale: false, gateway: null, restartWaiting: false };

  return {
    token, approvedAccess, approvedChats, accessStatic, accessGate, chatRouting, allowedUserId,
    workspace, stateDir, stateFile, chatLog, scheduleStore, scheduleOwner, scheduleTimezone,
    pidFile, stopRequestFile, inboxDir, outboxDir, imagesDir, model, effort, roleFile, agentName,
    sandbox, approvalPolicy, networkAccess, permissions, refreshUsageMirror, extraWritableRoots,
    generatedImagesRoot, codexExecutable, restartPlan, requestTimeoutMs, restart, engineCaps,
    localModel, slimProfile, localServer, localAgentId, local,
  };
}
