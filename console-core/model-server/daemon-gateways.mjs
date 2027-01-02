// Два шлюза демона моделей (../model-gateway): перед llama-server и перед облаком DeepSeek —
// открыть, закрыть, раздать ключи агентов (daemon.mjs — корень демона).
import { deepseekKeyPath, isPlausibleDeepseekKey, readDeepseekCatalog } from "../deepseek.mjs";
import { createModelGateway } from "../model-gateway/index.mjs";
import { fileVersion } from "./daemon-settings.mjs";
import { CLOUD_ENGINE, LOCAL_ENGINE } from "./index.mjs";

/** Открыть шлюз на прежнем порту, занят — на любом свободном. make(порт) → шлюз. */
async function listenNear(preferPort, make) {
  if (preferPort) {
    const gateway = make(preferPort);
    try { await gateway.listen(); return gateway; } catch { /* порт занят — ниже любой свободный */ }
  }
  const gateway = make(0);
  await gateway.listen();
  return gateway;
}

/**
 * daemon — объект демона (daemon.mjs): env, log, config, upstreamKey, agents, spend;
 * enginePort() — порт llama-server или null, deepseekKey() — прочитать ключ DeepSeek.
 */
export function createGateways(daemon, { enginePort, deepseekKey }) {
  const { env, log, upstreamKey, agents, spend } = daemon;
  const logOf = (source) => (event) => { if (event.event !== "request" || event.outcome !== "ok") log({ ...event, at: undefined, source }); };
  let local = null;
  let cloud = null;
  let closed = false; // демон уходит: новых шлюзов не открывать

  async function openLocal(preferPort) {
    local = await listenNear(preferPort, (port) => createModelGateway({
      port, upstream: `http://127.0.0.1:${enginePort() ?? 9}`, upstreamKey, agents: agents.forGateway(LOCAL_ENGINE),
      model: daemon.config.modelId, concurrency: daemon.config.parallel, log: logOf("gateway"),
    }));
    if (closed) await closeLocal();
  }

  const closeLocal = async () => { await local?.close().catch(() => { /* уже закрыт */ }); };

  // Ключ читается при открытии шлюза, при проверке и когда файл ключа сменился (владелец
  // сохранил новый) — не на каждый reload: на Windows это PowerShell с DPAPI, до минуты.
  // Чтение асинхронное: шлюзы в это время работают.
  let keyStamp = null;
  const keyFileStamp = () => fileVersion(deepseekKeyPath({ env }));
  async function readKey() {
    // Отметка файла — только после удачного чтения: сбой DPAPI (занятый Windows, срок)
    // иначе оставил бы DeepSeek без ключа до ручной проверки — следующий reload повторит.
    const stamp = keyFileStamp();
    let key = null;
    try { const k = await deepseekKey(); key = isPlausibleDeepseekKey(k) ? String(k).trim() : null; } catch { key = null; }
    keyStamp = key || stamp === "none" ? stamp : null;
    return key;
  }

  async function openCloud(preferPort) {
    const catalog = readDeepseekCatalog();
    const key = await readKey();
    if (closed) return;
    const { config } = daemon; // после чтения ключа: оно идёт до минуты
    cloud = await listenNear(preferPort, (port) => createModelGateway({
      port, upstreamKind: "chat", upstream: config.deepseek.baseUrl ?? catalog.baseUrl, upstreamKey: key, agents: agents.forGateway(CLOUD_ENGINE),
      model: config.deepseek.model, concurrency: catalog.concurrency, maxOutputTokens: catalog.maxOutputTokens, maxWaiting: 32,
      cloud: spend.hooks, log: logOf("deepseek"),
    }));
    if (closed) return closeCloud();
    log({ event: "deepseek_open", key: key !== null });
  }
  async function closeCloud() {
    const old = cloud;
    cloud = null;
    await old?.close().catch(() => {}); // уже закрыт
  }

  return {
    get local() { return local; },
    get cloud() { return cloud; },
    openLocal,
    openCloud,
    /** Обращались ли к модели за последние ms — или обращаются сейчас. */
    usedWithin: (ms) => [local, cloud].some((gateway) => {
      const now = gateway?.status();
      return now && (now.running + now.waiting > 0 || Date.now() - now.lastUsedAt < ms);
    }),
    /** Демон уходит: закрыть оба; шлюз, который ещё ждёт ключ, уже не откроется. */
    async close() {
      closed = true;
      await closeLocal();
      await closeCloud();
    },
    /** Шлюз перед llama-server заново, на том же порту (сменились места или модель). */
    async reopenLocal() {
      const { port } = local;
      await local.close();
      await openLocal(port);
    },
    /** DeepSeek по новой настройке: выключен — закрыт; сменились модель или адрес — заново; иначе
     *  ключ перечитан, если его файл сменился. */
    async refreshCloud(changed) {
      if (!daemon.config.deepseek?.enabled) return closeCloud();
      if (!cloud || changed) {
        const port = cloud?.port ?? null;
        await closeCloud();
        return openCloud(port);
      }
      if (keyFileStamp() !== keyStamp) cloud?.setUpstreamKey(await readKey());
      cloud?.setAgents(agents.forGateway(CLOUD_ENGINE));
    },
    /** Ключи агентов — обоим шлюзам (выдан или отозван). */
    shareAgents() {
      local.setAgents(agents.forGateway(LOCAL_ENGINE));
      cloud?.setAgents(agents.forGateway(CLOUD_ENGINE));
    },
    /** Проверка ключа DeepSeek запросом баланса; ключ перечитывается. null — шлюз закрыт. */
    async checkCloud() {
      if (!cloud) return null;
      const key = await readKey();
      if (!cloud) return null;
      cloud.setUpstreamKey(key);
      return cloud.checkUpstream();
    },
  };
}
