// Расход DeepSeek за сутки: токены и оценка в долларах по агентам (spend.json), предел дня и
// брони ходов в пути (daemon.mjs — корень демона). Сутки — по часам этой машины. Только числа: ни
// текстов, ни ключей.
import { readFileSync } from "node:fs";

import { costOf } from "../deepseek.mjs";
import { stripBom, writeFileAtomic } from "../fsutil.mjs";
import { isValidId } from "../ids.mjs";
import { spendFile } from "./index.mjs";

const COUNTERS = ["requests", "inputTokens", "cachedTokens", "outputTokens", "estimated"];
const isPlain = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isAmount = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const roundUsd = (usd) => Math.round(usd * 1e6) / 1e6;
const today = () => new Date().toLocaleDateString("sv");

/** Содержимое spend.json → { date, agents } или null: чужой вид целиком, без догадок по частям. */
export function parseSpend(raw) {
  if (!isPlain(raw) || typeof raw.date !== "string" || !isPlain(raw.agents)) return null;
  const agents = {};
  for (const [id, a] of Object.entries(raw.agents)) {
    if (!isValidId(id) || !isPlain(a) || !isAmount(a.usd)) return null;
    const entry = { usd: a.usd };
    for (const field of COUNTERS) {
      if (a[field] !== undefined && !isAmount(a[field])) return null;
      entry[field] = a[field] ?? 0;
    }
    agents[id] = entry;
  }
  return { date: raw.date, agents };
}

/** Итог за сутки для здоровья демона. */
export function summarizeSpend({ date, agents }, unreadable) {
  const list = Object.values(agents);
  const sum = (field) => list.reduce((n, a) => n + (Number(a[field]) || 0), 0);
  return {
    date, usd: roundUsd(sum("usd")), requests: sum("requests"), estimated: sum("estimated"), unreadable,
    inputTokens: sum("inputTokens"), cachedTokens: sum("cachedTokens"), outputTokens: sum("outputTokens"),
    agents: Object.fromEntries(Object.entries(agents).map(([id, a]) => [id, { usd: a.usd, requests: a.requests }])),
  };
}

/** → { spend } | { missing } | { bad } */
function readSpendFile(path) {
  let text;
  try { text = readFileSync(path, "utf8"); } catch (error) { return error?.code === "ENOENT" ? { missing: true } : { bad: true }; }
  try { const spend = parseSpend(JSON.parse(stripBom(text))); return spend ? { spend } : { bad: true }; } catch { return { bad: true }; }
}

/** deepseek() — свежий раздел настройки (daemon-settings.mjs): согласия и предел дня. */
export function createSpend({ env, log, deepseek }) {
  // Файл за сегодня есть, но не читается (битый, чужой вид) и копия тоже — учёт потерян: до конца
  // суток отказ «предел» всем (лучше не пустить, чем тратить вслепую).
  let lost = false;
  let dirty = false;
  let spend = load();

  function load() {
    const empty = { date: today(), agents: {} };
    const main = readSpendFile(spendFile(env));
    // Копия пишется вместе с файлом: её дата — дата и испорченного файла.
    const bak = main.spend ? null : readSpendFile(`${spendFile(env)}.bak`);
    if (bak?.spend && main.bad) log({ event: "spend_restored" });
    const found = main.spend ?? bak.spend;
    if (found) return found.date === empty.date ? found : empty;
    if (main.missing && bak.missing) return empty;
    // За какие сутки был файл — не узнать: считаем, что за сегодня.
    lost = true;
    log({ event: "spend_unreadable" });
    return empty;
  }
  /** Сутки сменились — счёт с нуля. */
  function roll() {
    if (spend.date === today()) return;
    spend = { date: today(), agents: {} };
    lost = false;
    dirty = true;
  }
  function save() {
    if (!dirty || lost) return;
    dirty = false;
    const text = JSON.stringify(spend);
    try { writeFileAtomic(spendFile(env), text); writeFileAtomic(`${spendFile(env)}.bak`, text); } catch (error) { log({ event: "write_failed", file: "spend", code: error?.code ?? "" }); }
  }

  // Брони ходов в пути: оценка (вход и весь возможный вывод) до настоящего расхода. Без них
  // N ходов, вставших в очередь при почти исчерпанном пределе, прошли бы все разом.
  const reserved = new Map(); // агент → Set броней в долларах
  const reservedUsd = (agentId) => [...(reserved.get(agentId) ?? [])].reduce((n, hold) => n + hold.usd, 0);

  /** Отказ до сети: DeepSeek выключен, согласия нет, учёт потерян, предел дня исчерпан. */
  function refuse(agentId) {
    roll();
    const settings = deepseek();
    if (!settings?.enabled || !Object.hasOwn(settings.consents ?? {}, agentId)) return "consent";
    if (lost) return "cap";
    const cap = settings.dailyCapUsd;
    return cap && (spend.agents[agentId]?.usd ?? 0) + reservedUsd(agentId) >= cap ? "cap" : null;
  }

  return {
    save,
    summary() { roll(); return summarizeSpend(spend, lost); },
    /** Допуск и учёт для шлюза облака (createModelGateway, cloud). */
    hooks: {
      refuse: (agentId) => refuse(agentId),
      reserve(agentId, estimate, { model } = {}) {
        const why = refuse(agentId);
        if (why) return { refused: why };
        const hold = { usd: costOf(estimate, model) };
        if (!reserved.has(agentId)) reserved.set(agentId, new Set());
        reserved.get(agentId).add(hold);
        return { release: () => { const set = reserved.get(agentId); set?.delete(hold); if (set && !set.size) reserved.delete(agentId); } };
      },
      onUsage(agentId, usage, { model } = {}) {
        roll();
        const usd = costOf(usage, model);
        const a = spend.agents[agentId] ??= { requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, estimated: 0, usd: 0 };
        a.requests++;
        a.inputTokens += usage.input_tokens ?? 0;
        a.cachedTokens += usage.input_tokens_details?.cached_tokens ?? 0;
        a.outputTokens += usage.output_tokens ?? 0;
        if (usage.estimated) a.estimated++;
        a.usd = roundUsd(a.usd + usd);
        dirty = true;
        save();
      },
    },
  };
}
