// /liver на «Паузе агентов»: приёмники Telegram остановлены вместе с агентами, и снять паузу с телефона было бы
// некому. Пока пауза стоит, планировщик таймеров (timers-cli.mjs) — он один на компьютер и паузу переживает —
// сам смотрит очереди ботов остановленных агентов и исполняет в них только /liver и её кнопки. Тем же
// обработчиком и по тем же правилам: telegram-commands.mjs.
//
// Очередь остаётся за агентом: getUpdates БЕЗ offset ничего не подтверждает (как проба спящего,
// service/sleep.mjs). Поэтому после паузы агент получит и эту /liver; второй раз на неё не отвечают
// (telegram-liver.mjs, firstTime).
//
// Одного бота двое не опрашивают (Telegram ответил бы 409). Работающего агента здесь не спрашивают: его канал
// отобрал бы такой опрос. Спящих на паузе не спрашивает служба: rowState (service/supervise-plan.mjs) и
// супервизор Windows (Test-FleetPaused в panel/launch-all.ps1) до пробы не доходят, а проба, начатая перед
// самой паузой, успевает кончиться за SETTLE_MS. Паузу сняли посреди взгляда — наложиться может один короткий
// запрос: очередь он не меняет, агент свой опрос повторяет, а проба службы считает неясность поводом будить.
import { readFleetStatus } from "./agent-status.mjs";
import { chatLogRoot } from "./chat-log.mjs";
import { knownEngine } from "./engines.mjs";
import { ownerApi, ownerTarget } from "./owner-message.mjs";
import { isPaused, readPause } from "./pause-state.mjs";
import { SUPERVISOR_POLICY } from "./supervisor-policy.mjs";
import { CALLBACK_PREFIX, commandNameOf } from "./telegram-command-base.mjs";
import { createPanelCommands } from "./telegram-commands.mjs";
import { resolveAgent } from "./timers.mjs";

const FLOOD_MS = SUPERVISOR_POLICY.sleep.floodBackoffSeconds * 1000;
const PEEK_TIMEOUT_MS = 10_000;
const PEEK_LIMIT = 100;
/** Состояния, в которых процесса агента точно нет; спящих до паузы спрашивала служба. */
const PROBED = ["sleeping", "sleep-probe-failed"];
const STOPPED = new Set(["closed", ...PROBED]);
/** Проба спящего — два запроса подряд, у каждого свой срок (service/sleep.mjs). */
const SETTLE_MS = 2 * SUPERVISOR_POLICY.sleep.probeTimeoutSeconds * 1000;

const isLiver = (update) => (update.callback_query
  ? String(update.callback_query.data ?? "").startsWith(`${CALLBACK_PREFIX}liver:`)
  : commandNameOf(update.message, ["liver"], "") === "liver");

/** look() — один взгляд на все боты; вне паузы ничего не спрашивает и ничего не помнит. */
export function createPausedListener({ env = process.env, log = () => {}, now = Date.now, tokenOf } = {}) {
  const bots = new Map(); // ключ агента → { tg, commands, seen: номера разобранных обновлений, nextAt }

  async function botOf(key) {
    if (!bots.has(key)) {
      const agent = resolveAgent(key.slice(key.indexOf(":") + 1), env);
      if (!agent?.enabled || !agent.stateDir) return null;
      const target = ownerTarget(agent, env, { tokenOf });
      if (!target.chat) return null; // владелец не известен — слушать некого
      const tg = await ownerApi(target, { env });
      const commands = createPanelCommands({
        stateDir: chatLogRoot(agent.engine, agent.stateDir), call: (method, payload) => tg.call(method, payload), env, agent, log: (line) => log(`${key}: ${line}`),
      });
      bots.set(key, { tg, commands, seen: new Set(), nextAt: 0 });
      // Начатое самим агентом до паузы: досказать итог. Ждать его здесь не надо.
      void commands.resume({ only: ["liver"] }).catch((error) => log(`${key}: итог прошлого действия: ${error.message}`));
    }
    return bots.get(key);
  }

  async function peek(key) {
    const bot = await botOf(key);
    if (!bot || now() < bot.nextAt) return;
    const response = await bot.tg.request("getUpdates", undefined, { timeoutMs: PEEK_TIMEOUT_MS, query: `timeout=0&limit=${PEEK_LIMIT}` });
    if (response.status === 429) bot.nextAt = now() + FLOOD_MS;
    const body = await response.json();
    if (body?.ok !== true) throw new Error(`HTTP ${response.status}`);
    const fresh = body.result.filter((update) => !bot.seen.has(update.update_id));
    bot.seen = new Set(body.result.map((update) => update.update_id));
    for (const update of fresh.filter(isLiver)) {
      if (update.callback_query) await bot.commands.callback(update.callback_query);
      else await bot.commands.command(update.message);
    }
  }

  return {
    async look() {
      const pause = readPause(env);
      if (!isPaused(pause)) { bots.clear(); return; }
      const settled = !(now() - Date.parse(pause.since) < SETTLE_MS);
      const fleet = readFleetStatus(env);
      if (!fleet.running) return; // снимок стар: кто работает, не известно
      await Promise.all(fleet.agents.filter((agent) => knownEngine(agent.kind) && STOPPED.has(agent.state) && (settled || !PROBED.includes(agent.state)))
        .map((agent) => peek(agent.key).catch((error) => log(`пауза: /liver у ${agent.key} не проверена: ${error.message}`))));
    },
  };
}
