// Ключи шлюза моделей: проверка, отпечатки и чей ключ в запросе (index.mjs — корень шлюза).
// Сверка — за постоянное время со всеми ключами; в файле ключ прочитал бы любой агент, поэтому
// вместо него принимается отпечаток {sha256} (так ключи хранит сервер моделей).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const MIN_KEY_LENGTH = 32;

/** Новый ключ агента или шлюза: 32 случайных байта. */
export const newGatewayKey = () => randomBytes(32).toString("base64url");

const digest = (value) => createHash("sha256").update(String(value)).digest();

export function checkKey(key, what) {
  if (typeof key !== "string" || key.length < MIN_KEY_LENGTH || !/^[\x21-\x7e]+$/.test(key)) {
    throw new TypeError(`${what}: key must be at least ${MIN_KEY_LENGTH} printable characters`);
  }
}

/** Отпечаток ключа агента для хранения: sha256 в hex. */
export const gatewayKeyDigest = (key) => { checkKey(key, "key"); return digest(key).toString("hex"); };

function keyDigest(value, what) {
  if (value && typeof value === "object") {
    const hex = String(value.sha256 ?? "");
    if (!/^[0-9a-f]{64}$/.test(hex)) throw new TypeError(`${what}: sha256 must be 64 hex digits`);
    return Buffer.from(hex, "hex");
  }
  checkKey(value, what);
  return digest(value);
}

/** Ключи агентов и разовые ключи проверки; upstreamKey() — ключ шлюза к модели или null. */
export function createAgentKeys({ upstreamKey }) {
  let agents = [];
  // Разовые ключи проверки (вопрос панели «работает?», демон — control probe): от имени агента —
  // его согласие, предел и учёт расходов, — но ход всегда «other» (не впереди лички владельца),
  // а класс хода им не поставить. Живут только в памяти и снимаются сразу после ответа.
  const probes = new Set();

  return {
    /** Ключи агентов целиком: id → ключ или отпечаток {sha256}. */
    setAgents(map) {
      const entries = map instanceof Map ? [...map] : Object.entries(map ?? {});
      const own = upstreamKey();
      const ownDigest = own === null ? null : digest(own);
      const seen = new Set();
      agents = entries.map(([id, key]) => {
        const d = keyDigest(key, `agent ${id}`);
        const hex = d.toString("hex");
        if (seen.has(hex)) throw new TypeError("two agents share one key");
        if (ownDigest && timingSafeEqual(d, ownDigest)) throw new TypeError("agent key equals the upstream key");
        seen.add(hex);
        return { id: String(id), digest: d };
      });
    },
    has: (agentId) => agents.some((agent) => agent.id === agentId),
    get count() { return agents.length; },
    /** Агент по заголовку Authorization, без раннего выхода. → { id, probe } или null. */
    agentOf(header) {
      const match = /^Bearer[ ]+(\S+)$/i.exec(String(header ?? ""));
      const given = digest(match ? match[1] : "");
      let found = null;
      for (const agent of agents) if (timingSafeEqual(given, agent.digest) && match) found = { id: agent.id, probe: false };
      for (const entry of probes) if (timingSafeEqual(given, entry.digest) && match) found = { id: entry.id, probe: true };
      return found;
    },
    /** Разовый ключ проверки от имени агента (только в памяти). → снять ключ. */
    addProbeKey(agentId, key) {
      checkKey(key, "probe key");
      const entry = { id: String(agentId), digest: digest(key) };
      probes.add(entry);
      return () => { probes.delete(entry); };
    },
  };
}
