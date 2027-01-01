// Вопрос панели «работает?» модели агента (команда probe канала управления).
// Панель спрашивает модель агента одним неизменным вопросом (ключ словаря probe.prompt) тем же
// путём, что и ходы агента: его шлюз, его согласие и предел расходов, учёт — на него. Ни
// инструментов, ни переписки, ни Telegram: ответ возвращается только панели.
import http from "node:http";

import { translator } from "../i18n.mjs";
import { cloudErrorKind } from "../model-gateway/chat-completions.mjs";
import { RESPONSES_PATH, newGatewayKey } from "../model-gateway/index.mjs";
import { PROBE_TIMEOUT_MS } from "./index.mjs";

const PROBE_MAX_OUTPUT = 256;
const PROBE_ANSWER_CHARS = 300;

/** Запрос к своему шлюзу потоком, как у Codex. → { status, text, timeout? } */
export function askGateway(port, key, body, timeoutMs) {
  return new Promise((resolve) => {
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    // Общий срок: timeout у http.request — только тишина сокета, а шлюз шлёт «: keepalive»
    // каждые 10 с — без общего срока вопрос держал бы «занято» до пределов шлюза (15 мин).
    let expired = false;
    let done = false;
    const finish = (value) => { if (done) return; done = true; clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => { expired = true; req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })); }, timeoutMs);
    const req = http.request({
      host: "127.0.0.1", port, method: "POST", path: RESPONSES_PATH, timeout: timeoutMs,
      headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${key}`, accept: "text/event-stream", "content-type": "application/json", "content-length": payload.length },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { if (text.length < 1_000_000) text += c; });
      res.on("end", () => finish({ status: res.statusCode, text, timeout: expired }));
      res.on("error", () => finish({ status: 0, text, timeout: expired }));
      res.on("aborted", () => finish({ status: 0, text, timeout: expired }));
    });
    req.on("timeout", () => { expired = true; req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })); });
    req.on("error", (error) => finish({ status: 0, text: "", timeout: expired || error?.code === "ETIMEDOUT" }));
    req.end(payload);
  });
}

/**
 * Ответ шлюза на вопрос панели → { ok: true, answer } | { ok: false, kind }. kind — облачный
 * вид (cloud_<вид>, тексты codex.cloud.error.<вид>) или свой: busy, warming, timeout, empty, failed.
 */
export function probeAnswer({ status, text = "", timeout = false }) {
  if (timeout) return { ok: false, kind: "timeout" };
  const kindOf = (type, message = "") => {
    const cloud = cloudErrorKind(`${type} ${message}`);
    if (cloud) return `cloud_${cloud}`;
    if (type === "model_busy") return "busy";
    if (type === "model_unavailable") return "warming";
    if (type === "timeout" || /did not answer in time/.test(message)) return "timeout";
    return "failed";
  };
  if (status !== 200) {
    let error = null;
    try { error = JSON.parse(text)?.error ?? null; } catch { error = null; }
    return { ok: false, kind: kindOf(String(error?.type ?? ""), String(error?.message ?? "")) };
  }
  const events = [];
  for (const block of String(text).split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
    if (!data || data === "[DONE]") continue;
    try { events.push(JSON.parse(data)); } catch { /* не событие */ }
  }
  const failed = events.find((e) => e?.type === "response.failed" || e?.type === "error");
  if (failed) {
    const error = failed.response?.error ?? failed.error ?? failed;
    return { ok: false, kind: kindOf(String(error?.code ?? error?.type ?? ""), String(error?.message ?? "")) };
  }
  const done = events.find((e) => e?.type === "response.completed");
  const fromOutput = (done?.response?.output ?? [])
    .filter((item) => item?.type === "message")
    .flatMap((item) => item.content ?? []).filter((c) => c?.type === "output_text").map((c) => String(c.text ?? "")).join("");
  const fromDeltas = events.filter((e) => e?.type === "response.output_text.delta").map((e) => String(e.delta ?? "")).join("");
  const answer = (fromOutput || fromDeltas).replace(/\s+/g, " ").trim();
  if (!done) return { ok: false, kind: "failed" };
  if (!answer) return { ok: false, kind: "empty" };
  return { ok: true, answer: answer.length > PROBE_ANSWER_CHARS ? `${answer.slice(0, PROBE_ANSWER_CHARS)}…` : answer };
}

/**
 * Вопрос панели модели агента через шлюз (createModelGateway): разовый ключ от имени агента,
 * ответ потоком, ключ снят. → { ok, answer? , kind?, ms }
 */
export async function probeGateway(gateway, agentId, { lang = "en", timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const key = newGatewayKey();
  const remove = gateway.addProbeKey(agentId, key);
  const started = Date.now();
  try {
    const prompt = translator(lang)("probe.prompt");
    const reply = await askGateway(gateway.port, key, { input: prompt, stream: true, max_output_tokens: PROBE_MAX_OUTPUT }, timeoutMs);
    return { ...probeAnswer(reply), ms: Date.now() - started };
  } finally { remove(); }
}
