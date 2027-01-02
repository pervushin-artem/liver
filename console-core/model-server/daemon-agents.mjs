// Ключи агентов демона моделей (agents.json): id → { sha256, engine }. На диске только
// отпечатки; сам ключ агент получает один раз, при выдаче (daemon.mjs — корень демона).
import { basename } from "node:path";

import { readJsonState, writeFileAtomic } from "../fsutil.mjs";
import { isValidId } from "../ids.mjs";
import { gatewayKeyDigest, newGatewayKey } from "../model-gateway/index.mjs";
import { GATEWAY_ENGINES, ModelServerError, agentsFile, cloudEngine } from "./index.mjs";

/** Список из файла: чужое и битое отброшено; прежний вид записи — строка, это local. */
export function parseAgents(data) {
  const raw = data?.agents && typeof data.agents === "object" ? data.agents : {};
  return Object.fromEntries(Object.entries(raw)
    .map(([id, v]) => [id, typeof v === "string" ? { sha256: v, engine: "local" } : { sha256: String(v?.sha256 ?? ""), engine: String(v?.engine ?? "local") }])
    .filter(([id, v]) => isValidId(id) && /^[0-9a-f]{64}$/.test(v.sha256) && GATEWAY_ENGINES.includes(v.engine)));
}

/** deepseek() — свежий раздел настройки (daemon-settings.mjs): согласия владельца. */
export function createAgentList({ env, log, deepseek }) {
  let agents = {};
  // agents.json пишется поверх (выдача и отзыв ключа): испорченный откладывается рядом, строка
  // в журнал, начало с чистого; не читается — в памяти остаётся прежний список, файл не тронут,
  // а выдача и отзыв ключа отказывают (agents_unreadable), пока файл снова не прочитается.
  let loaded = false;
  function load() {
    let data;
    try {
      data = readJsonState(agentsFile(env), { onCorrupt: ({ aside, error }) => log({ event: "agents_corrupt", aside: basename(aside), error: String(error?.message ?? error) }) });
    } catch (error) {
      if (loaded) log({ event: "read_failed", file: "agents", code: error?.code ?? "" });
      loaded = false;
      return;
    }
    loaded = true;
    agents = parseAgents(data);
  }
  /** Правка списка: не прочитан — прочитать; не читается — отказ, а не пустое поверх. */
  function edit(change) {
    if (!loaded) load();
    if (!loaded) throw new ModelServerError("agents_unreadable");
    change();
    writeFileAtomic(agentsFile(env), JSON.stringify({ agents }));
  }
  load();

  return {
    load,
    get count() { return Object.keys(agents).length; },
    /** Отпечатки для шлюза движка. Агент на DeepSeek без согласия владельца на него (снято,
     *  правлено руками) ключом не входит. */
    forGateway(engineId) {
      const consents = cloudEngine(engineId) ? deepseek()?.consents ?? {} : null;
      return Object.fromEntries(Object.entries(agents)
        .filter(([id, v]) => v.engine === engineId && (!consents || Object.hasOwn(consents, id)))
        .map(([id, v]) => [id, { sha256: v.sha256 }]));
    },
    /** Новый ключ агента; прежний больше не действует. */
    issue(agentId, engineId) {
      const key = newGatewayKey();
      edit(() => { agents[agentId] = { sha256: gatewayKeyDigest(key), engine: engineId }; });
      return key;
    },
    /** → был ли ключ. */
    revoke(agentId) {
      let had = false;
      edit(() => { had = Object.hasOwn(agents, agentId); delete agents[agentId]; });
      return had;
    },
  };
}
