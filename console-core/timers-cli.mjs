// Командная строка таймеров панели: node console-core/timers.mjs <команда> …
//
// Ею пользуются три стороны, и права у них разные:
//   * агент (в окружении есть AGENT_CONSOLE_AGENT_ID — его ставит лаунчер) — только
//     СВОИ таймеры: list, add, edit, pause, resume, delete, fire, history;
//   * консольная панель (PowerShell) — всё, включая служебные panel-sync и delivered;
//     JSON она получает файлом (--json-out) и отдаёт файлом (--input): аргументы и
//     вывод внешней программы Windows PowerShell 5.1 пропускает через ANSI-кодировку,
//     и кириллица в тексте задания превратилась бы в мусор;
//   * человек в консоли — то же, что панель.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

import {
  addTimer, callerFromEnv, claimConsole, claimDaemon, clearStartRequest, deleteTimer, describeSchedule, failPending, fireNow, heartbeat,
  listStartRequests, listTimers, markDelivered, parseEvery, parseMoment, readDaemon, readHistory, readListener, retireDaemon,
  releaseConsole, resolveAgent, staleEvents, tick, timersDir, updateTimer, writePanelState,
} from "./timers.mjs";
import { currentCodeStamp, knownCodeStamp } from "./agent-code.mjs";
import { agentRoots, consoleHome, secretaryRoot } from "./paths.mjs";
import { colleagueLine, listColleagues, mailResultText } from "./agent-mail.mjs";
import { sendAgentMessageShown } from "./agent-mail-copy.mjs";
import { parseArgs } from "./cli-args.mjs";
import { lazyImport } from "./lazy-import.mjs";
import { isPaused, readPause } from "./pause-state.mjs";
import { translator } from "./i18n.mjs";
import { hasForeign, whoText } from "./foreign-log.mjs";
import { readJsonRequired, stripBom, writeFileAtomic } from "./fsutil.mjs";
import { appendLog } from "./log-file.mjs";
import { securePrivateRoots } from "./private-dirs.mjs";
import { nodeChildEnv } from "./platform/programs.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке

const SELF = fileURLToPath(new URL("./timers.mjs", import.meta.url));
const TICK_MS = Number(process.env.AGENT_CONSOLE_TIMER_TICK_MS || 15_000);

/** Как часто демон смотрит боты остановленных агентов, пока стоит пауза: кнопку нажимают и ждут. */
const PAUSED_LOOK_MS = Number(process.env.AGENT_CONSOLE_PAUSED_LOOK_MS || 4000);

const USAGE = `Таймеры панели агентов — долговечные расписания, которые не истекают и переживают перезапуск.

  list [--agent <id>]                         список таймеров
  add  --every <30m|1h|2h30m|1d> | --cron "<мин час день мес день-недели>" [--tz <зона>]
       --prompt "<текст>" | --prompt-file <файл>
       [--agent <id>] [--title "<название>"] [--first <ЧЧ:ММ|дата ISO>] [--until <дата ISO>]
       [--offline skip|start] [--paused]
  edit <id> [те же параметры]                 изменить
  pause <id> | resume <id> | delete <id>      приостановить, возобновить, удалить
  fire <id>                                    сработать сейчас (расписание не сдвигается)
  history [--agent <id>]                       последние срабатывания

Переписка агентов одного проекта (только для агента):
  agents                                       кому можно написать: все агенты панели
  send --to <id агента> --text "<текст>"       написать любому агенту панели

Сама панель (только для агента, по просьбе владельца):
  liver <действие>                             прислать владельцу кнопку: без его нажатия ничего не будет;
                                               restart, update, pause, sleepon, sleepoff, winnew, winold

Агент видит и меняет только свои таймеры; --agent у него можно не указывать.
--offline start — если агент не запущен, панель его поднимет; skip (по умолчанию) —
срабатывание пропускается и это видно в панели.
Общие ключи: --home <каталог консоли>, --json (вывод JSON), --json-out <файл>, --input <файл.json>.`;

const OPERATOR_ONLY = new Set(["tick", "daemon", "ensure-daemon", "panel-sync", "delivered", "console-claim", "console-release", "clear-start", "start-failed", "status"]);

// Поверхность команды для АГЕНТА. Лаунчер разрешает сессии ровно строку
// `node "…/timers.mjs" --home "<дом>" *` (permissions.allow). Звёздочка в правиле
// Claude Code НЕ пропускает составные команды — проверено исполнением (claude -p,
// scratch): `;`, `&&`, `||`, `|`, `>`, `$(…)`, backticks — все ОТКЛОНЕНЫ, прошла
// только сама команда. Значит единственная поверхность — флаги этой же команды.
//
// Поэтому агенту разрешён лишь фиксированный набор флагов, и НИ ОДИН из них не
// принимает путь: без этого `--prompt-file "<дом>/security/totp.json" --json`
// прочитал бы секрет 2FA и ключ подписи (timers-cli читает файл в prompt и
// отдаёт его обратно) — ровно те секреты, что закрывает запрет на каталог
// консоли. Запрещены как класс: --prompt-file, --input, --json-out (ещё и пишет
// файл), повторный --home (первый прибит правилом), --agent (агент всегда сам).
// Набор прибит равенством в тестах.
/**
 * Агент завёл бессрочный таймер — напомнить про срок: иначе таймеры «на пару дней» живут
 * вечно и владельцу приходится просить их убрать. Таймеры владельца — без напоминания.
 */
/** Агенту: таймер помечен — заведён, когда рядом писали не владельцы (foreign-log.mjs). */
function originNote(timer, t = translator("ru")) {
  if (!hasForeign(timer?.origin)) return "";
  return t("timer.origin.cli_note", { who: whoText(timer.origin, t) || t("timer.origin.who_unknown") });
}

export function foreverHint(timer, caller) {
  if (caller?.kind !== "agent" || timer?.until) return "";
  return `Таймер бессрочный — так и надо, если задача постоянная. Если он нужен только на время, срок ставится так: edit ${timer.id} --until <дата ISO>.`;
}

export const AGENT_ALLOWED_FLAGS = Object.freeze(["json", "every", "cron", "tz", "first", "prompt", "title", "until", "offline", "paused", "limit", "to", "text"]);
const AGENT_ALLOWED_FLAG_SET = new Set(AGENT_ALLOWED_FLAGS);

/** Отвергает у агентского вызова всё, кроме единственного --home и белого списка. */
function assertAgentArgvSafe(argv) {
  let homeSeen = 0;
  for (const token of argv) {
    if (typeof token !== "string" || !token.startsWith("--")) continue;
    const name = token.slice(2);
    if (name === "home") { if (++homeSeen > 1) throw new Error("второй --home агенту недоступен"); continue; }
    if (!AGENT_ALLOWED_FLAG_SET.has(name)) throw new Error(`флаг --${name} агенту недоступен`);
  }
}

/** --prompt-file (только оператор): запрет читать секреты через поле задания. */
function assertSafePromptFile(path, env) {
  const full = resolvePath(String(path));
  const guarded = [consoleHome(env), ...agentRoots(env).map((r) => r.root), secretaryRoot(env)];
  const inside = (parent) => {
    const p = resolvePath(parent).replace(/[\\/]+$/, "") + "/";
    const c = full.replace(/\\/g, "/") + "/";
    return (c.replace(/\\/g, "/")).toLowerCase().startsWith(p.replace(/\\/g, "/").toLowerCase());
  };
  if (guarded.some(inside)) {
    throw new Error("--prompt-file не читает каталоги консоли, состояния агентов и секретов (там токены и 2FA); дайте текст через --prompt");
  }
}

function readInput(options) {
  if (!options.input) return {};
  return readJsonRequired(String(options.input));
}

/** Параметры командной строки → поля таймера (только заданные). */
function changesFrom(rawOptions, now, env = process.env) {
  const input = readInput(rawOptions);
  // Панель передаёт и расписание в файле (--input) теми же именами, что у ключей.
  const options = { ...rawOptions };
  for (const name of ["every", "cron", "tz", "first", "until", "offline"]) {
    if (input[name] !== undefined && options[name] === undefined) options[name] = input[name] === null ? true : input[name];
    delete input[name];
  }
  const changes = { ...input };
  if (options.every !== undefined || options.cron !== undefined) {
    if (options.every !== undefined && options.cron !== undefined) throw new Error("либо --every, либо --cron");
    changes.schedule = options.every !== undefined
      ? { kind: "interval", everyMinutes: parseEvery(options.every), anchor: options.first ? parseMoment(options.first, now) : null }
      : { kind: "cron", expression: String(options.cron), timeZone: options.tz ? String(options.tz) : undefined };
  }
  if (options.prompt !== undefined) changes.prompt = String(options.prompt);
  if (options["prompt-file"]) {
    assertSafePromptFile(options["prompt-file"], env);
    changes.prompt = stripBom(readFileSync(String(options["prompt-file"]), "utf8"));
  }
  if (options.title !== undefined) changes.title = String(options.title);
  if (options.until !== undefined) changes.until = options.until === true ? null : String(options.until);
  if (options.offline !== undefined) changes.whenOffline = String(options.offline);
  if (options.agent !== undefined) changes.agent = String(options.agent);
  if (options.paused) changes.enabled = false;
  return changes;
}

function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

const RESULT_LABELS = {
  delivered: "доставлено", queued: "в очереди", skipped: "пропущено", failed: "сбой", finished: "закончился",
};

function describeResult(result) {
  if (!result) return "ещё не срабатывал";
  return `${RESULT_LABELS[result.status] ?? result.status} ${fmtTime(result.at)}${result.detail ? ` — ${result.detail}` : ""}`;
}

function describeTimer(t) {
  const state = !t.enabled ? "пауза" : t.lastResult?.status === "finished" ? "закончился" : "вкл";
  return [
    `${t.id}  ${t.agent}  «${t.title}»`,
    `   ${describeSchedule(t.schedule)}; следующий: ${t.enabled && state === "вкл" ? fmtTime(t.nextFireAt) : "—"}; ${state}` +
      `${t.until ? `; до ${fmtTime(t.until)}` : "; бессрочно"}; если агент не запущен: ${t.whenOffline === "start" ? "поднять" : "пропустить"}`,
    `   последний: ${describeResult(t.lastResult)}`,
  ].join("\n");
}

function output(options, value, human) {
  if (options["json-out"]) writeFileAtomic(String(options["json-out"]), JSON.stringify(value));
  if (options.json) process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  else if (!options["json-out"] && human) process.stdout.write(`${human}\n`);
}

/** Поднять демона, если живого нет или он работает с прежним кодом: демон переживает и сервер, и службу, и
 *  без замены новая версия до таймеров не дошла бы. Живость — по пульсу (readDaemon): номер из файла после
 *  перезагрузки мог достаться чужому процессу. */
export function ensureDaemon(env = process.env, { start = startDaemon, kill } = {}) {
  const code = knownCodeStamp(env);
  if (readDaemon(env).alive && !(code && retireDaemon(env, code, { kill }))) return false;
  start(env);
  return true;
}

function startDaemon(env) {
  const child = spawn(process.execPath, [SELF, "daemon"], { detached: true, stdio: "ignore", windowsHide: true, env: nodeChildEnv(env) });
  // Без обработчика сбой запуска (Node обновили, прежнего пути нет) уронил бы вызвавшего.
  child.once("error", (error) => console.error(`таймеры: планировщик не запущен: ${error.message}`));
  child.unref();
}

/** На «Паузе агентов» /liver слушает демон (liver-paused.mjs): больше некому. Процесс сам по себе не держит. */
async function listenWhilePaused(env, log) {
  let listener = null;
  let trouble = "";
  for (;;) {
    try {
      if (!listener && isPaused(readPause(env))) listener = (await lazyImport(() => import("./liver-paused.mjs"), { log })).createPausedListener({ env, log });
      await listener?.look();
      trouble = "";
    } catch (error) {
      if (error.message !== trouble) log(`/liver на паузе: ${error.message}`);
      trouble = error.message;
    }
    await new Promise((done) => { setTimeout(done, PAUSED_LOOK_MS).unref(); });
  }
}

async function runDaemon(env) {
  securePrivateRoots(env);
  if (!claimDaemon(env, new Date(), { tickMs: TICK_MS, code: currentCodeStamp({ env }) })) return 0;   // уже работает — второй не нужен
  const logFile = join(timersDir(env), "daemon.log");
  const log = (message) => { try { appendLog(logFile, `${new Date().toISOString()} ${message}\n`); } catch { /* журнал не важнее обхода */ } };
  log(`демон таймеров запущен, pid ${process.pid}`);
  void listenWhilePaused(env, log);
  for (;;) {
    try {
      const summary = tick({ env });
      const fired = summary.fired.length + summary.skipped.length + summary.failed.length;
      if (fired) log(`сработало ${summary.fired.length}, пропущено ${summary.skipped.length}, сбоев ${summary.failed.length}`);
      if (summary.unclear.length) log(`ввод в консоль мог не дойти до агента, повтора не будет: ${summary.unclear.join(", ")}`);
      if (!heartbeat(env)) { log("место демона занял другой процесс — выхожу"); return 0; }
    } catch (error) {
      log(`сбой тика: ${error.message}`);
    }
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
}

export async function runCli(argv, baseEnv = process.env) {
  const { positional, options } = parseArgs(argv);
  // --home — каталог консоли явно (так команда стоит в разрешении агента, как и
  // команда расхода подписки); без него — AGENT_CONSOLE_HOME или профиль.
  const env = typeof options.home === "string" ? { ...baseEnv, AGENT_CONSOLE_HOME: options.home } : baseEnv;
  const command = positional[0] ?? "help";
  const caller = callerFromEnv(env);
  const now = new Date();
  try {
    if (caller.kind === "agent") {
      // Сначала поверхность, потом смысл: ни один агентский флаг не берёт путь,
      // поэтому читать --input/--prompt-file нельзя ещё до разбора команды.
      if (OPERATOR_ONLY.has(command)) throw new Error(`команда ${command} — только для панели, не для агента`);
      assertAgentArgvSafe(argv);
    }
    switch (command) {
      case "help": case "--help": process.stdout.write(`${USAGE}\n`); return 0;
      case "list": {
        const timers = listTimers({ env, caller, agent: options.agent ? String(options.agent) : undefined });
        output(options, { timers }, timers.length ? timers.map(describeTimer).join("\n") : "Таймеров нет.");
        return 0;
      }
      case "add": {
        const timer = addTimer(changesFrom(options, now, env), { env, caller, now });
        const hint = foreverHint(timer, caller);
        const note = originNote(timer);
        output(options, hint ? { timer, hint } : { timer }, `Таймер заведён:\n${describeTimer(timer)}${hint ? `\n${hint}` : ""}${note ? `\n${note}` : ""}`);
        return 0;
      }
      case "edit": {
        const changes = changesFrom(options, now, env);
        const timer = updateTimer(String(positional[1] ?? changes.id ?? ""), changes, { env, caller, now });
        const note = originNote(timer);
        output(options, { timer }, `Таймер изменён:\n${describeTimer(timer)}${note ? `\n${note}` : ""}`);
        return 0;
      }
      case "pause": case "resume": {
        const timer = updateTimer(String(positional[1] ?? ""), { enabled: command === "resume" }, { env, caller, now });
        output(options, { timer }, `${command === "resume" ? "Возобновлён" : "Приостановлен"}:\n${describeTimer(timer)}`);
        return 0;
      }
      case "delete": {
        const timer = deleteTimer(String(positional[1] ?? ""), { env, caller });
        output(options, { deleted: timer.id }, `Удалён таймер ${timer.id} «${timer.title}».`);
        return 0;
      }
      case "fire": {
        const timer = fireNow(String(positional[1] ?? ""), { env, caller, now });
        output(options, { timer }, `Сработал вне расписания: ${describeResult(timer.lastResult)}`);
        return 0;
      }
      case "agents": {
        const t = translator("ru");
        const list = listColleagues({ env, caller });
        const lines = list.agents.map((a) => `  ${colleagueLine(a, t)}`);
        output(options, list, list.agents.length ? [t("mail.list.head"), ...lines].join("\n") : t("mail.list.none"));
        return 0;
      }
      case "send": {
        const result = await sendAgentMessageShown({ to: options.to === true ? "" : options.to, text: options.text === true ? "" : options.text }, { env, caller, now });
        output(options, result, mailResultText(result));
        return 0;
      }
      case "liver": {
        const { askLiver } = await lazyImport(() => import("./liver-ask.mjs")); // остальным командам он ни к чему
        const sent = await askLiver(positional[1], { env, caller });
        output(options, { sent }, sent);
        return 0;
      }
      case "history": {
        const agent = String(options.agent ?? (caller.kind === "agent" ? caller.agentId : ""));
        if (!agent) throw new Error("укажите --agent");
        if (caller.kind === "agent" && agent !== caller.agentId) throw new Error("агент видит только свою историю");
        const limit = Number(options.limit) || 20;
        // Сессии чата — история только своих таймеров: в названиях бывают чужие дела.
        const own = caller.chat && !caller.chatOwner ? new Set(listTimers({ env, caller }).map((t) => t.id)) : null;
        const items = own
          ? readHistory(agent, { env, limit: 1000 }).filter((i) => own.has(i.timerId)).slice(0, limit)
          : readHistory(agent, { env, limit });
        output(options, { history: items }, items.length ? items.map((i) => `${fmtTime(i.at)}  «${i.title}»  ${describeResult(i)}`).join("\n") : "Срабатываний не было.");
        return 0;
      }
      case "tick": { const summary = tick({ env, now }); output(options, summary, JSON.stringify(summary)); return 0; }
      case "daemon": return await runDaemon(env);
      case "ensure-daemon": { const started = ensureDaemon(env); output(options, { started }, started ? "Демон таймеров запущен." : "Демон таймеров уже работает."); return 0; }
      case "status": {
        const timers = listTimers({ env, caller });
        const agents = [...new Set(timers.map((t) => t.agent))];
        const value = {
          daemon: readDaemon(env),
          timers,
          listeners: Object.fromEntries(agents.map((a) => [a, readListener(a, env)])),
        };
        output(options, value, `Демон: ${value.daemon.alive ? `работает (pid ${value.daemon.pid})` : "не запущен"}; таймеров: ${timers.length}.`);
        return 0;
      }
      case "panel-sync": {
        // Раз в минуту от консольной панели: кто спит; в ответ — кого поднять и что
        // доставить вводом в консоль (сессии без слушателя).
        const input = readInput(options);
        writePanelState({ sleeping: Array.isArray(input.sleeping) ? input.sleeping.map(String) : [] }, { env, now });
        const started = ensureDaemon(env);
        const timers = listTimers({ env, caller });
        const value = {
          daemonStarted: started,
          daemon: readDaemon(env),
          startRequests: listStartRequests(env),
          stale: staleEvents({ env, now, olderThanMs: Number(input.staleAfterMs ?? 60_000) }),
          timers: timers.map((t) => ({ id: t.id, agent: t.agent, title: t.title, enabled: t.enabled, nextFireAt: t.nextFireAt,
            schedule: describeSchedule(t.schedule), lastResult: t.lastResult, lastResultText: describeResult(t.lastResult),
            whenOffline: t.whenOffline, until: t.until, prompt: t.prompt, scheduleRaw: t.schedule })),
        };
        output(options, value, "");
        return 0;
      }
      case "delivered": {
        const agent = String(options.agent ?? "");
        if (!resolveAgent(agent, env)) throw new Error(`нет агента ${agent}`);
        markDelivered(agent, String(options.events ?? "").split(",").filter(Boolean), { env, via: String(options.via ?? "console") });
        output(options, { ok: true }, "Отмечено.");
        return 0;
      }
      case "console-claim": {
        // Захват событий для ввода в консоль (timers.mjs claimConsole). Путь квитанции — файлом
        // (--input): в нём бывает кириллица профиля.
        const agent = String(options.agent ?? "");
        if (!resolveAgent(agent, env)) throw new Error(`нет агента ${agent}`);
        const result = claimConsole(agent, String(options.events ?? "").split(",").filter(Boolean), { env, receipt: String(readInput(options).receipt ?? "") });
        output(options, result, result.claimed ? "Захвачено." : "Не захвачено.");
        return 0;
      }
      case "console-release": {
        const agent = String(options.agent ?? "");
        if (!resolveAgent(agent, env)) throw new Error(`нет агента ${agent}`);
        releaseConsole(agent, String(options.events ?? "").split(",").filter(Boolean), { env });
        output(options, { ok: true }, "Снято.");
        return 0;
      }
      case "start-failed": {
        // Причину супервизор передаёт файлом (--input): в ней кириллица.
        const agent = String(options.agent ?? "");
        if (!resolveAgent(agent, env)) throw new Error(`нет агента ${agent}`);
        const failed = failPending(agent, readInput(options).reason, { env });
        clearStartRequest(agent, env);
        output(options, { failed }, `Отмечено сбоем: ${failed}.`);
        return 0;
      }
      case "clear-start": { clearStartRequest(String(options.agent ?? ""), env); output(options, { ok: true }, "Снято."); return 0; }
      default: throw new Error(`неизвестная команда «${command}». node console-core/timers.mjs help — справка`);
    }
  } catch (error) {
    if (options["json-out"]) writeFileAtomic(String(options["json-out"]), JSON.stringify({ error: error.message }));
    process.stderr.write(`Ошибка: ${error.message}\n`);
    return 1;
  }
}
