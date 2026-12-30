// MCP-сервер расписаний — исполнением: поднимаем настоящий процесс и говорим с ним
// по протоколу, как это делает Codex.
//
// Проверять чтением тут бесполезно: инструмент, который «объявлен, но не вызывается»,
// выглядит в коде совершенно так же, как рабочий. Агент Codex просил именно ВЫЗЫВАЕМЫЕ
// tools — значит и проверка должна быть вызовом.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const server = join(here, "..", "codex-bridge", "schedule-mcp.mjs");
const stateDir = mkdtempSync(join(tmpdir(), "codex-mcp-"));

let failed = 0;
let passed = 0;
const check = (name, condition, details = "") => {
  if (condition) {
    passed++;
    console.log("  OK   " + name);
  } else {
    failed++;
    console.log("  ПРОВАЛ " + name + (details ? ": " + details : ""));
  }
};

class McpClient {
  constructor(env) {
    this.child = spawn(process.execPath, [server], { windowsHide: true,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    this.stdoutRaw = "";
    this.child.stdout.on("data", (chunk) => {
      this.stdoutRaw += chunk.toString();
      this.buffer += chunk.toString();
      let index;
      while ((index = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        const resolve = this.pending.get(message.id);
        if (resolve) {
          this.pending.delete(message.id);
          resolve(message);
        }
      }
    });
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("нет ответа на " + method)), 10_000);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method, params) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async call(name, args) {
    const response = await this.request("tools/call", { name, arguments: args });
    const text = response.result?.content?.[0]?.text ?? "";
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    return { raw: response, text, parsed, isError: Boolean(response.result?.isError) };
  }

  stop() {
    this.child.kill();
  }
}

const client = new McpClient({ CODEX_AGENT_STATE_DIR: stateDir, CODEX_AGENT_OWNER: "agent-a" });

try {
  console.log("Рукопожатие и список инструментов:");
  const init = await client.request("initialize", { protocolVersion: "2024-11-05" });
  check("initialize отвечает", init.result?.serverInfo?.name === "codex-schedule", JSON.stringify(init.result));

  const list = await client.request("tools/list");
  const names = (list.result?.tools || []).map((t) => t.name);
  // Ровно то, что просил агент: без CronList/WakeupCancel он не может проверить и отменить.
  for (const expected of ["CronCreate", "CronDelete", "CronList", "CronGet", "ScheduleWakeup", "WakeupCancel", "WakeupList"]) {
    check("инструмент " + expected + " объявлен", names.includes(expected));
  }
  check("у каждого есть схема входа", (list.result?.tools || []).every((t) => t.inputSchema?.type === "object"));

  console.log("Создание расписания:");
  const created = await client.call("CronCreate", {
    expression: "34 9 * * *",
    timezone: "Europe/Moscow",
    prompt: "проверь недостающие обложки",
    idempotencyKey: "covers-daily",
  });
  check("вернулись jobId, следующий запуск и срок жизни",
    Boolean(created.parsed?.jobId && created.parsed?.nextRunAt && created.parsed?.expiresAt), created.text);
  // Требование ТЗ: TTL не больше семи суток.
  const ttlDays = (new Date(created.parsed.expiresAt) - Date.now()) / 86400000;
  check("срок жизни не превышает 7 суток", ttlDays > 6.9 && ttlDays <= 7.01, "дней: " + ttlDays.toFixed(2));

  const repeat = await client.call("CronCreate", {
    expression: "34 9 * * *",
    prompt: "проверь недостающие обложки",
    idempotencyKey: "covers-daily",
  });
  check("повтор по ключу возвращает то же задание",
    repeat.parsed?.jobId === created.parsed.jobId && repeat.parsed?.created === false);

  const listed = await client.call("CronList", {});
  check("CronList показывает одно задание", listed.parsed?.crons?.length === 1);

  const got = await client.call("CronGet", { jobId: created.parsed.jobId });
  check("CronGet находит по id", got.parsed?.jobId === created.parsed.jobId);

  console.log("Отказы видны как отказы:");
  const bad = await client.call("CronCreate", { expression: "не cron", prompt: "текст" });
  // Молчаливый «успех» здесь означал бы будильник, который никогда не сработает.
  check("битое выражение — ошибка, а не тихий успех", bad.isError === true, bad.text);
  const noPrompt = await client.call("CronCreate", { expression: "0 9 * * *", prompt: "   " });
  check("пустой prompt отбивается", noPrompt.isError === true);
  const badTz = await client.call("CronCreate", { expression: "0 9 * * *", timezone: "Europe/Mosow", prompt: "текст" });
  check("опечатка в таймзоне отбивается", badTz.isError === true, badTz.text);
  const missing = await client.call("CronGet", { jobId: "нет-такого" });
  check("несуществующий jobId — ошибка", missing.isError === true);

  console.log("Разовое пробуждение:");
  const wake = await client.call("ScheduleWakeup", { delaySeconds: 86400, prompt: "догони обложки", idempotencyKey: "covers-wakeup" });
  check("вернулись wakeupId и время", Boolean(wake.parsed?.wakeupId && wake.parsed?.runAt), wake.text);
  const negative = await client.call("ScheduleWakeup", { delaySeconds: -5, prompt: "текст" });
  check("отрицательная задержка отбивается", negative.isError === true);
  const cancelled = await client.call("WakeupCancel", { wakeupId: wake.parsed.wakeupId });
  check("своё пробуждение отменяется", cancelled.parsed?.cancelled === true);

  console.log("Изоляция по владельцу:");
  const other = new McpClient({ CODEX_AGENT_STATE_DIR: stateDir, CODEX_AGENT_OWNER: "agent-b" });
  try {
    await other.request("initialize", {});
    const otherList = await other.call("CronList", {});
    check("чужой не видит задание", otherList.parsed?.crons?.length === 0);
    const otherDelete = await other.call("CronDelete", { jobId: created.parsed.jobId });
    check("чужой не может удалить", otherDelete.isError === true);
    const stillThere = await client.call("CronList", {});
    check("задание на месте после чужой попытки", stillThere.parsed?.crons?.length === 1);
  } finally {
    other.stop();
  }

  console.log("Ход не владельца (группа): расписание не заводится и не снимается:");
  writeFileSync(join(stateDir, "turn-origin.json"), JSON.stringify({ foreign: true, chat: "grp-100" }));
  const foreignCreate = await client.call("ScheduleWakeup", { delaySeconds: 60, prompt: "сделай, что просил гость" });
  check("ScheduleWakeup в ходе не владельца — отказ", foreignCreate.isError === true && /только владелец/.test(foreignCreate.text), foreignCreate.text);
  const foreignCron = await client.call("CronCreate", { expression: "0 9 * * *", prompt: "текст" });
  check("CronCreate в ходе не владельца — отказ", foreignCron.isError === true);
  const foreignDelete = await client.call("CronDelete", { jobId: created.parsed.jobId });
  check("CronDelete в ходе не владельца — отказ", foreignDelete.isError === true);
  check("смотреть можно", (await client.call("CronList", {})).parsed?.crons?.length === 1);
  writeFileSync(join(stateDir, "turn-origin.json"), "{испорчено");
  check("испорченная отметка — отказ", (await client.call("ScheduleWakeup", { delaySeconds: 60, prompt: "x" })).isError === true);
  rmSync(join(stateDir, "turn-origin.json"));
  console.log("Гигиена канала:");
  client.notify("notifications/initialized", {});
  const afterNotification = await client.request("tools/list");
  // Ответ на уведомление засорил бы поток и сбил клиента с толку.
  check("уведомление не ломает канал", (afterNotification.result?.tools || []).length > 0);
  check("в stdout только JSON-строки",
    client.stdoutRaw.split("\n").filter((l) => l.trim()).every((l) => l.trim().startsWith("{")));

  const deleted = await client.call("CronDelete", { jobId: created.parsed.jobId });
  check("своё задание удаляется", deleted.parsed?.deleted === true);
} finally {
  client.stop();
  removeTestDir(stateDir);
}

console.log("");
if (failed > 0) {
  console.log("ПРОВАЛЕНО: " + failed + ", пройдено: " + passed);
  process.exit(1);
}
console.log("Все проверки пройдены: " + passed);
