// Командная строка сервера моделей: node console-core/model-server/cli.mjs <команда>.
//
// Её зовут супервизоры (panel/launch-all.ps1 — ensure раз в 30 с, только если есть файл
// настройки; служба Linux/macOS зовёт ensureModelServer, ensure.mjs, напрямую) и человек в консоли. Агенту
// (в окружении AGENT_CONSOLE_AGENT_ID или AGENT_CONSOLE_ENGINE) — ничего: ключи и остановка общего сервера не его дело.
//
//   ensure                поднять демона, если локальные модели включены и он не запущен; с прежним кодом — заменить, когда ходов нет
//   status                здоровье: состояние, модель, память, очередь, последняя ошибка
//   reload                перечитать настройку (сменилась модель — движок перезапустится)
//   stop                  остановить демона и движок
//   issue-key --agent <id>   новый ключ агента для шлюза — ТОЛЬКО в stdout, никогда в файл
//   revoke-key --agent <id>  отозвать ключ агента
//   model-on <движок> <id>   включена ли модель агента (agentModelOn): true | false
// Общие ключи: --home <каталог консоли>, --json, --json-out <файл> (кроме issue-key).

import { writeFileAtomic } from "../fsutil.mjs";
import { ENGINE_ENV } from "../caller.mjs";
import { TextError, messageOf, translator } from "../i18n.mjs";
import { ensureModelServer } from "./ensure.mjs";
import { agentModelOn, controlRequest, issueAgentKey, modelServerStatus, stopModelServer } from "./index.mjs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

import { isMain } from "../platform/is-main.mjs";
function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) options[a.slice(2)] = true;
      else { options[a.slice(2)] = next; i++; }
    } else positional.push(a);
  }
  return { positional, options };
}

export async function runCli(argv, baseEnv = process.env, { out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s) } = {}) {
  const { positional, options } = parseArgs(argv);
  const env = typeof options.home === "string" ? { ...baseEnv, AGENT_CONSOLE_HOME: options.home } : baseEnv;
  const command = positional[0] ?? "help";
  const emit = (value, human) => {
    if (typeof options["json-out"] === "string") writeFileAtomic(options["json-out"], JSON.stringify(value));
    if (options.json) out(`${JSON.stringify(value, null, 2)}\n`);
    else if (typeof options["json-out"] !== "string" && human) out(`${human}\n`);
  };
  try {
    // Любой агент (переменные его сессии ставит лаунчер) — отказ: ключи и остановка общего
    // сервера не его дело. Канал управления песочнице на Windows и так недоступен (труба).
    // model-on только читает настройку — ей отказывать незачем.
    if ((String(env.AGENT_CONSOLE_AGENT_ID ?? "").trim() || String(env[ENGINE_ENV] ?? "").trim()) && !["help", "--help", "model-on"].includes(command)) {
      throw new TextError("cli.caller.agent_refused", { command: `model-server ${command}` });
    }
    switch (command) {
      case "help": case "--help":
        out("node console-core/model-server/cli.mjs ensure | status | reload | stop | issue-key --agent <id> | revoke-key --agent <id> | model-on <engine> <id> [--home <dir>] [--json] [--json-out <file>]\n");
        return 0;
      case "ensure": {
        const result = ensureModelServer(env);
        emit({ result }, { disabled: "Локальные модели выключены.", running: "Сервер моделей уже работает.", started: "Сервер моделей запущен.", replacing: "Сервер моделей меняется на новую версию: прежний уйдёт, если модель никому не отвечает.", paused: "Агенты на паузе: сервер моделей поднимется после снятия." }[result]);
        return 0;
      }
      case "status": {
        const value = modelServerStatus(env);
        emit(value, `Сервер моделей: ${!value.enabled ? "выключен" : value.running ? `${value.status?.state ?? "работает"} (pid ${value.pid})` : "не запущен"}`);
        return 0;
      }
      case "reload": emit(await controlRequest(env, "reload"), "Настройка перечитана."); return 0;
      case "stop": { const stopped = await stopModelServer(env); emit({ stopped }, stopped ? "Сервер моделей остановлен." : "Сервер моделей не запущен."); return 0; }
      case "issue-key": {
        // Ключ — только в поток вывода вызывающему (он кладёт его в окружение app-server):
        // файл с ключом прочёл бы любой агент.
        if (options["json-out"]) throw new Error("issue-key не пишет ключ в файл");
        const key = await issueAgentKey(String(options.agent ?? ""), env);
        out(options.json ? `${JSON.stringify({ key })}\n` : `${key}\n`);
        return 0;
      }
      case "model-on": out(`${agentModelOn(String(positional[1] ?? ""), String(positional[2] ?? ""), env)}\n`); return 0;
      case "revoke-key": emit(await controlRequest(env, "revoke-key", { agent: String(options.agent ?? "") }), "Ключ отозван."); return 0;
      default: throw new Error(`неизвестная команда «${command}»`);
    }
  } catch (error) {
    const message = messageOf(error, translator("ru"));
    if (typeof options["json-out"] === "string" && command !== "issue-key") writeFileAtomic(options["json-out"], JSON.stringify({ error: message, kind: error?.kind ?? null }));
    err(`Ошибка: ${message}\n`);
    return 1;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await runCli(process.argv.slice(2));
}
