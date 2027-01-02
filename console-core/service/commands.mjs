// Команды веб-панели службе (service.mjs): взять из папки, исполнить, ответить. Действия с агентами — agent-actions.mjs.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import { PANEL_ACTIONS, commandsDir, resultsDir, validateCommand } from "../agent-status.mjs";
import { chatsDirOf, knownEngine } from "../engines.mjs";
import { stripBom, writeFileAtomic } from "../fsutil.mjs";
import { messageOf, panelTranslator } from "../i18n.mjs";
import { startLiverJob } from "../liver-jobs.mjs";
import { loadTimers } from "../timers.mjs";
import { late } from "../wiring.mjs";
import { pathEngineOf } from "./fleet.mjs";
import { reserveSecretary } from "./reserve.mjs";
import { IDLE_MS } from "./sleep.mjs";

const COMMAND_MAX_AGE_MS = 120_000;
const RESULT_KEEP_MS = 600_000;
const CHAT_ACTIONS = { "chat-stop": "stop", "chat-restart": "restart", "chat-reset-context": "reset-context", "chat-resume-loop": "resume-loop" };

/** Зависимости — из объекта службы (service.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createCommands(service) {
  const { env, exclusive, fleet, isWanted, locks, log, now, pidOf, readDecisions, run, servicePause, stopProcess, writeDecisions } = service;
  const { answer, brokenAnswer, changeModel, start, stop, stopAll, syncTimers } = late(service, "служба");

  function chatControl(agent, chat, action) {
    const dir = chatsDirOf(agent.stateDir, pathEngineOf(agent), chat);
    if (!existsSync(dir)) return answer(false, "registry.service.no_chat", { chat });
    mkdirSync(join(dir, "control"), { recursive: true, mode: 0o700 });
    const name = `${String(now()).padStart(19, "0")}-${createHash("sha256").update(`${Math.random()}`).digest("hex").slice(0, 16)}.json`;
    writeFileAtomic(join(dir, "control", name), JSON.stringify({ action, at: new Date(now()).toISOString() }));
    return answer(true, "registry.service.chat_done", { chat });
  }

  async function execute(command) {
    const { action, target, value } = validateCommand(command);
    const listed = fleet();
    // Агент без каталога (problem) в общих командах не участвует: путей у него нет.
    const agents = listed.filter((a) => !a.problem);
    if (action === "refresh") return answer(true, "registry.service.refreshed");
    if (action === "sleep") {
      const decisions = readDecisions();
      decisions.sleepEnabled = value === "on" || (value !== "off" && !decisions.sleepEnabled);
      // Выключен — спящие остаются лежать («закрыт»), как на Windows; включён снова — опять спят.
      writeDecisions(decisions);
      return decisions.sleepEnabled ? answer(true, "registry.service.sleep_on", { minutes: IDLE_MS / 60_000 }) : answer(true, "registry.service.sleep_off");
    }
    const partial = ({ stopped, failed }) => answer(false, "registry.service.stop_failed", { stopped: stopped.join(", ") || panelTranslator(env)("ps.quit.nobody"), names: failed.join("; ") });
    const sleepTail = () => (readDecisions().sleepEnabled ? ` ${panelTranslator(env)("ps.action.stop_all_sleep_tail")}` : "");
    if (action === "liver") return startLiverJob(env, value).then(() => answer(true, "liver.job.started"));
    if (action === "pause") return servicePause.command(value);
    if (action === "quit") {
      // Сначала отметка выхода: присмотр, сон и таймеры больше никого не поднимают.
      run.quitting = true;
      if (value !== "agents") return answer(true, "registry.service.quit");
      // Выход — не решение о каждом агенте: отметок «остановлен человеком» Claude и Codex не получают.
      const outcome = await stopAll(agents, servicePause.dismiss(agents), { byOwner: false });
      return outcome.failed.length ? partial(outcome) : answer(true, "registry.service.quit_all");
    }
    if (action === "stop-all") {
      const outcome = await stopAll(agents, servicePause.dismiss(agents));
      if (outcome.failed.length) return partial(outcome);
      const done = answer(true, "registry.service.stopped_all");
      return { ...done, message: done.message + sleepTail() };
    }
    const agent = agents.find((a) => a.key === target);
    const broken = brokenAnswer(listed.find((a) => a.key === target));
    if (broken) return broken;
    if (PANEL_ACTIONS.find((a) => a.id === action).scope !== "fleet" && !agent) return answer(false, "registry.service.no_agent", { name: target });
    if (CHAT_ACTIONS[action]) return chatControl(agent, value, CHAT_ACTIONS[action]);
    if (action === "start") return exclusive(agent, () => start(agent));
    if (action === "stop" || action === "reserve") {
      // Подъём после паузы отменяется сразу, не дожидаясь очереди агента. Ждавший его ещё не
      // запущен: отмена и есть остановка.
      const lifted = (action === "stop" || agent.kind === "secretary") && servicePause.dismiss([agent]).length > 0;
      const halt = async () => {
        const result = await stop(agent);
        return lifted && !result.ok ? answer(true, "pause.answer.dismissed", { names: agent.key }) : result;
      };
      return exclusive(agent, action === "stop" ? halt : () => reserveSecretary(agent, { alive: pidOf(agent) > 0, reserved: !lifted && !isWanted(agent, new Set()), stop: halt, answer }));
    }
    if (action === "restart") return exclusive(agent, async () => { await stopProcess(agent); return start(agent); });
    // Список читается заново: пока команда ждала очереди, модель могли сменить.
    if (action === "model") return exclusive(agent, () => changeModel(fleet().find((a) => a.key === target) ?? agent, value));
    // «Таймеры» из веб-панели: обработать сейчас, а не ждать обхода (как супервизор Windows).
    if (action === "timers") {
      if (!knownEngine(agent.kind)) return answer(false, "registry.service.timers_unsupported");
      syncTimers();
      const count = loadTimers(env).timers.filter((x) => x.agent === agent.name).length;
      return answer(true, "registry.service.timers_synced", { name: agent.key, count });
    }
    if (action === "wake") {
      // Ручной будильник (кнопка у «СБОЙ API»): текст в консоль набирает лаунчер общего режима.
      if (!knownEngine(agent.kind)?.wake) return answer(false, "ps.action.wake_claude_only");
      if (!agent.shared) return answer(false, "registry.service.wake_per_chat", { name: agent.key });
      if (!pidOf(agent)) return answer(false, locks.check(agent) ? "ps.action.wake_manual" : "ps.action.wake_no_window", { name: agent.key });
      mkdirSync(join(agent.stateDir, "shared"), { recursive: true });
      writeFileAtomic(join(agent.stateDir, "shared", "wake.request"), new Date(now()).toISOString());
      return answer(true, "ps.action.wake_sent", { name: agent.key });
    }
    return answer(false, "registry.service.unsupported_action");
  }

  function writeResult(id, { ok, message }) {
    writeFileAtomic(join(resultsDir(env), `${id}.json`), JSON.stringify({ id, ok, message: String(message), at: new Date(now()).toISOString() }));
  }

  /** Забрать команды: файл удаляется ДО исполнения — падение службы не повторит команду. */
  function takeCommands() {
    const dir = commandsDir(env);
    const running = [];
    for (const name of existsSync(dir) ? readdirSync(dir).sort() : []) {
      const id = basename(name, ".json");
      if (!name.endsWith(".json") || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) continue;
      let text;
      try {
        text = readFileSync(join(dir, name), "utf8");
        rmSync(join(dir, name));
      } catch { continue; } // заберём на следующем тике
      running.push((async () => {
        let result;
        try {
          const command = JSON.parse(stripBom(text));
          // Старая команда (служба не работала) не должна исполниться внезапно. !(<=) — и для NaN.
          if (!(Math.abs(now() - Date.parse(command.issuedAt)) <= COMMAND_MAX_AGE_MS)) result = answer(false, "registry.service.expired");
          else result = await execute(command);
        } catch (error) {
          log(`команда ${id}: ${error.message}`);
          result = { ok: false, message: messageOf(error, panelTranslator(env)) };
        }
        try { writeResult(id, result); } catch (error) { log(`ответ на команду ${id} не записан: ${error.message}`); }
      })());
    }
    return running;
  }

  function cleanResults() {
    const dir = resultsDir(env);
    for (const name of existsSync(dir) ? readdirSync(dir) : []) {
      try { if (now() - statSync(join(dir, name)).mtimeMs > RESULT_KEEP_MS) rmSync(join(dir, name)); } catch { /* уже нет */ }
    }
  }

  return { takeCommands, cleanResults };
}
