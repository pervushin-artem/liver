// Память агентов на странице: подписи отчёта (web-panel/server-memory.mjs, приходит с живым
// состоянием — live.js) — без DOM. Страница берёт их из globalThis.AgentMemory, тесты (tests/test-web-memory.mjs) — тем
// же файлом через vm.
"use strict";

(function (root) {
  let tr = (key) => key;
  function setTranslator(fn) { tr = typeof fn === "function" ? fn : (key) => key; }

  /** Объём коротко: «640 МБ», «1,2 ГБ». Не число или ноль — null (страница ставит прочерк). */
  function memoryText(mb, locale = "ru") {
    if (!Number.isFinite(mb) || mb <= 0) return null;
    if (mb < 1024) return tr("mem.mb", { value: new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(Math.max(1, Math.round(mb))) });
    return tr("mem.gb", { value: new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(mb / 1024) });
  }

  /** Память агента из отчёта: { mb, processes } или null (отчёта нет, агента в нём нет). */
  function agentMemory(report, key) {
    if (!report || report.unavailable) return null;
    return (report.agents ?? []).find((a) => a.key === key) ?? null;
  }

  /** Строка итога над таблицей: «Агенты: 5,4 ГБ · свободно 3,1 из 16,0 ГБ» и общие службы. */
  function totalLine(report, locale = "ru") {
    if (!report || report.unavailable) return null;
    const agents = memoryText(report.totalMb, locale) ?? tr("mem.mb", { value: 0 });
    const m = report.machine;
    const main = m && Number.isFinite(m.totalMb) && Number.isFinite(m.freeMb)
      ? tr("mem.total_machine", { agents, free: memoryText(m.freeMb, locale) ?? tr("mem.mb", { value: 0 }), total: memoryText(m.totalMb, locale) })
      : tr("mem.total", { agents });
    const shared = (report.shared ?? []).filter((s) => s.mb > 0).map((s) => tr("mem.shared_item", { name: tr(`mem.shared.${s.id}`), value: memoryText(s.mb, locale) }));
    return [main, ...shared].join(" · ");
  }

  /** Подпись того, как считается память (метрика снимка системы). */
  function metricHint(report) {
    const metric = ["private", "workingSet", "pss", "rss"].includes(report?.metric) ? report.metric : null;
    return metric ? tr(`mem.metric.${metric}`) : "";
  }

  root.AgentMemory = { setTranslator, memoryText, agentMemory, totalLine, metricHint };
})(globalThis);
