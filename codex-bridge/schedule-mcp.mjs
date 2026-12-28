// MCP-сервер расписаний: даёт агенту Codex инструменты, которых у него не было.
//
// Зачем отдельный процесс, а не функции внутри моста: инструменты обязаны быть ВИДНЫ
// МОДЕЛИ в списке доступных, а не быть кнопками панели (требование агента, и оно
// правильное — иначе он не может ни проверить своё расписание, ни отменить его сам).
// Codex подключает внешние инструменты только протоколом MCP по stdio, отсюда и форма.
//
// Протокол реализован вручную, без SDK: нужны ровно три метода (initialize, tools/list,
// tools/call), а зависимость в обвязке — это ещё один источник обновлений и поломок там,
// где всё должно просто работать годами.
//
// STDOUT — ТОЛЬКО ПРОТОКОЛ. Любая отладочная печать в stdout ломает MCP-канал: клиент
// читает поток как последовательность JSON-RPC сообщений. Всё человеческое — в stderr.
import { createInterface } from "node:readline";
import { nextRun, CronError } from "../console-core/cron-schedule.mjs";
import { ScheduleStore } from "../console-core/schedule-store.mjs";
import { FOREIGN_SCHEDULE_REFUSAL, foreignTurn } from "./turn-origin.mjs";

const stateDir = process.env.CODEX_AGENT_STATE_DIR;
if (!stateDir) {
  console.error("[schedule-mcp] нужен CODEX_AGENT_STATE_DIR — каталог состояния агента");
  process.exit(1);
}
const owner = process.env.CODEX_AGENT_OWNER || stateDir;
const store = new ScheduleStore(stateDir);
const DEFAULT_TZ = process.env.CODEX_AGENT_TIMEZONE || "Europe/Moscow";
// Семь суток — потолок из ТЗ: расписание, о котором забыли, само перестаёт будить.
const MAX_CRON_TTL_SECONDS = 7 * 24 * 60 * 60;

const TOOLS = [
  {
    name: "CronCreate",
    description:
      "Создать повторяющееся расписание пробуждения. Возвращает jobId, время следующего запуска и срок жизни задания (не больше 7 суток; продлевается пересозданием).",
    inputSchema: {
      type: "object",
      properties: {
        expression: { type: "string", description: "cron из пяти полей, например «34 9 * * *»" },
        timezone: { type: "string", description: "таймзона, по умолчанию " + DEFAULT_TZ },
        prompt: { type: "string", description: "текст, который получит агент при пробуждении" },
        idempotencyKey: { type: "string", description: "повтор с тем же ключом вернёт уже созданное задание" },
        dedupeKey: {
          type: "string",
          description:
            "общий ключ задачи для cron и разового пробуждения: к нему дописывается дата тика, и работа за день делается один раз, каким бы будильником ни разбудили",
        },
        ttlSeconds: { type: "number", description: "срок жизни задания, по умолчанию и максимум " + MAX_CRON_TTL_SECONDS },
      },
      required: ["expression", "prompt"],
    },
  },
  {
    name: "CronDelete",
    description: "Удалить своё расписание по jobId. Чужие задания удалить нельзя.",
    inputSchema: {
      type: "object",
      properties: { jobId: { type: "string" } },
      required: ["jobId"],
    },
  },
  {
    name: "CronList",
    description: "Показать свои расписания: jobId, выражение, следующий запуск, срок жизни, последний тик.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "CronGet",
    description: "Показать одно своё расписание по jobId.",
    inputSchema: { type: "object", properties: { jobId: { type: "string" } }, required: ["jobId"] },
  },
  {
    name: "ScheduleWakeup",
    description:
      "Разовое пробуждение через delaySeconds. Возвращает wakeupId и точное время запуска. Используется вместе с cron как второй, независимый будильник.",
    inputSchema: {
      type: "object",
      properties: {
        delaySeconds: { type: "number", description: "через сколько секунд разбудить" },
        prompt: { type: "string", description: "текст, который получит агент при пробуждении" },
        idempotencyKey: { type: "string" },
        dedupeKey: {
          type: "string",
          description: "тот же общий ключ задачи, что у парного cron — тогда сработает только первый из двух будильников",
        },
      },
      required: ["delaySeconds", "prompt"],
    },
  },
  {
    name: "WakeupCancel",
    description: "Отменить своё разовое пробуждение по wakeupId.",
    inputSchema: { type: "object", properties: { wakeupId: { type: "string" } }, required: ["wakeupId"] },
  },
  {
    name: "WakeupList",
    description: "Показать свои запланированные разовые пробуждения.",
    inputSchema: { type: "object", properties: {} },
  },
];

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function fail(message) {
  // isError=true — модель обязана увидеть отказ как отказ, а не как пустой успешный ответ:
  // «расписание вроде создано, но его нет» — худший из возможных исходов для будильника.
  return { content: [{ type: "text", text: message }], isError: true };
}

// Завести, снять и поменять расписание — только в ходе владельца (turn-origin.mjs): иначе
// просьба участника группы сработала бы позже как поручение владельца.
const CHANGES = new Set(["CronCreate", "CronDelete", "ScheduleWakeup", "WakeupCancel"]);

function callTool(name, args) {
  const input = args && typeof args === "object" ? args : {};
  if (CHANGES.has(name) && foreignTurn(stateDir)) return fail(FOREIGN_SCHEDULE_REFUSAL);
  switch (name) {
    case "CronCreate": {
      const timezone = String(input.timezone || DEFAULT_TZ);
      const ttl = Math.min(Number(input.ttlSeconds) || MAX_CRON_TTL_SECONDS, MAX_CRON_TTL_SECONDS);
      if (!input.prompt || !String(input.prompt).trim()) {
        return fail("prompt обязателен: без текста пробуждение бессмысленно");
      }
      let runAt;
      try {
        runAt = nextRun(String(input.expression), timezone);
      } catch (error) {
        if (error instanceof CronError) return fail(String(error.message));
        throw error;
      }
      const { job, created } = store.addCron({
        owner,
        expression: String(input.expression),
        timezone,
        prompt: String(input.prompt),
        idempotencyKey: input.idempotencyKey ? String(input.idempotencyKey) : null,
        dedupeKey: input.dedupeKey ? String(input.dedupeKey) : null,
        nextRunAt: runAt.toISOString(),
        expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
      });
      return ok({ jobId: job.jobId, nextRunAt: job.nextRunAt, expiresAt: job.expiresAt, created });
    }
    case "CronDelete": {
      const removed = store.removeCron({ owner, jobId: String(input.jobId) });
      return removed ? ok({ deleted: true, jobId: input.jobId }) : fail("Задание " + input.jobId + " не найдено среди ваших");
    }
    case "CronList":
      return ok({ crons: store.listCrons(owner) });
    case "CronGet": {
      const job = store.listCrons(owner).find((c) => c.jobId === String(input.jobId));
      return job ? ok(job) : fail("Задание " + input.jobId + " не найдено среди ваших");
    }
    case "ScheduleWakeup": {
      const delay = Number(input.delaySeconds);
      if (!Number.isFinite(delay) || delay < 0) return fail("delaySeconds должен быть неотрицательным числом");
      if (!input.prompt || !String(input.prompt).trim()) {
        return fail("prompt обязателен: без текста пробуждение бессмысленно");
      }
      const runAt = new Date(Date.now() + delay * 1000).toISOString();
      const { wakeup, created } = store.addWakeup({
        owner,
        prompt: String(input.prompt),
        runAt,
        idempotencyKey: input.idempotencyKey ? String(input.idempotencyKey) : null,
        dedupeKey: input.dedupeKey ? String(input.dedupeKey) : null,
      });
      return ok({ wakeupId: wakeup.wakeupId, runAt: wakeup.runAt, created });
    }
    case "WakeupCancel": {
      const removed = store.removeWakeup({ owner, wakeupId: String(input.wakeupId) });
      return removed
        ? ok({ cancelled: true, wakeupId: input.wakeupId })
        : fail("Пробуждение " + input.wakeupId + " не найдено среди ваших");
    }
    case "WakeupList":
      return ok({ wakeups: store.listWakeups(owner) });
    default:
      return fail("Неизвестный инструмент: " + name);
  }
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let request;
  try {
    request = JSON.parse(text);
  } catch {
    console.error("[schedule-mcp] не JSON: " + text.slice(0, 120));
    return;
  }

  const { id, method, params } = request;
  // Уведомления (без id) ответа не требуют — отвечать на них значит слать мусор в канал.
  const isNotification = id === undefined || id === null;

  try {
    if (method === "initialize") {
      if (!isNotification) {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: (params && params.protocolVersion) || "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "codex-schedule", version: "1.0.0" },
          },
        });
      }
      return;
    }
    if (method === "tools/list") {
      if (!isNotification) send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      return;
    }
    if (method === "tools/call") {
      const result = callTool(params && params.name, params && params.arguments);
      if (!isNotification) send({ jsonrpc: "2.0", id, result });
      return;
    }
    if (isNotification) return;
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Метод не поддерживается: " + method } });
  } catch (error) {
    console.error("[schedule-mcp] " + (error && error.stack ? error.stack : error));
    if (!isNotification) {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: String((error && error.message) || error) } });
    }
  }
});

console.error("[schedule-mcp] готов; состояние: " + stateDir + "; владелец: " + owner);
