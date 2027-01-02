// Команды канала управления о ключах и моделях: выдать и отозвать ключ агента, проверить ключ
// DeepSeek, спросить модель агента (status, reload и stop — у корня, daemon.mjs).
import { isValidId } from "../ids.mjs";
import { probeGateway } from "./daemon-probe.mjs";
import { GATEWAY_ENGINES, ModelServerError, cloudEngine } from "./index.mjs";

/** Агент из тела команды и движок (не назван — local); чужое — отказ. */
function targetOf(body, named = "local") {
  if (!isValidId(body?.agent)) throw new ModelServerError("bad_agent");
  const engineId = String(named);
  if (!GATEWAY_ENGINES.includes(engineId)) throw new ModelServerError("bad_engine");
  return { agent: body.agent, engineId };
}

/** daemon — объект демона (daemon.mjs): log, config, agents, deepseek, gateways. */
export function createCommands(daemon) {
  const { log, agents, deepseek, gateways } = daemon;
  let probing = false;

  return {
    "issue-key": async (body) => {
      const { agent, engineId } = targetOf(body, body?.engine);
      if (cloudEngine(engineId)) {
        // Настройка — с диска (согласие могли дать только что, а reload ещё не пришёл);
        // config.deepseek описывает открытый шлюз (модель, адрес) и здесь не меняется.
        const settings = deepseek();
        if (!settings?.enabled || !gateways.cloud) throw new ModelServerError("deepseek_disabled");
        if (!Object.hasOwn(settings.consents ?? {}, agent)) throw new ModelServerError("deepseek_consent");
      }
      const key = agents.issue(agent, engineId);
      gateways.shareAgents();
      log({ event: "key_issued", agent, engine: engineId });
      return { key };
    },
    "revoke-key": async (body) => {
      if (!isValidId(body?.agent)) throw new ModelServerError("bad_agent");
      const revoked = agents.revoke(body.agent);
      gateways.shareAgents();
      log({ event: "key_revoked", agent: body.agent });
      return { revoked };
    },
    // Проверка ключа DeepSeek запросом баланса (без токенов модели).
    "deepseek-check": async () => {
      const result = await gateways.checkCloud();
      if (!result) throw new ModelServerError("deepseek_disabled");
      daemon.cloudCheck = { at: new Date().toISOString(), ...result };
      log({ event: "deepseek_check", ok: result.ok, kind: result.kind ?? null });
      return { check: daemon.cloudCheck };
    },
    // Вопрос панели «работает?» модели агента (daemon-probe.mjs). Вопрос — только свой, из
    // словаря: канал управления не передаёт модели чужой текст. Один вопрос за раз.
    probe: async (body) => {
      const { agent, engineId } = targetOf(body, body?.engine ?? undefined);
      const inCloud = cloudEngine(engineId);
      const target = inCloud ? gateways.cloud : daemon.config.enabled === true ? gateways.local : null;
      if (!target) throw new ModelServerError(inCloud ? "deepseek_disabled" : "local_disabled");
      if (probing) throw new ModelServerError("probe_busy");
      probing = true;
      try {
        const result = await probeGateway(target, agent, { lang: typeof body.lang === "string" ? body.lang : "en" });
        log({ event: "probe", agent, engine: engineId, ok: result.ok, kind: result.kind ?? null, ms: result.ms });
        return result;
      } finally { probing = false; }
    },
  };
}
