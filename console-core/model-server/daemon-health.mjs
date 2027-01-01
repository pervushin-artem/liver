// Здоровье демона моделей для панели (daemon.json, команда status): без ключей и текстов.

/** Последняя ошибка движка или шлюза — только вид и время. */
export function latestError(...errors) {
  const [last] = errors.filter(Boolean).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return last ? { kind: last.kind, at: last.at } : null;
}

/**
 * config — настройка; engine, gateway, cloud — их status() (шлюз закрыт — null); prepared —
 * последний подготовленный запуск (daemon-launch.mjs); fallback — откат CUDA; agents — сколько
 * ключей; deepseek — { check, spend, dailyCapUsd } для открытого облака.
 */
export function daemonHealth({ config, engine: e, gateway, cloud: c, prepared: { model, launch }, fallback, agents, deepseek, startedAt }) {
  const g = gateway ?? {};
  return {
    local: config.enabled === true,
    state: config.enabled === true ? e.state : "off",
    model: { id: config.modelId, file: config.model, source: config.modelSource ?? null, sizeBytes: model?.size ?? null, verified: model?.verified ?? null },
    engine: launch ? { build: launch.build, backend: launch.backend, device: launch.device, threads: launch.threads,
      contextSize: launch.contextSize, parallel: launch.parallel, sleepIdleSeconds: launch.sleepIdleSeconds } : null,
    fallback,
    memory: e.memory,
    queue: { concurrency: g.concurrency ?? null, running: g.running ?? 0, waiting: g.waiting ?? 0, waitingDm: g.waitingDm ?? 0 },
    agents,
    counters: { requests: g.requests ?? 0, completed: g.completed ?? 0, failed: g.failed ?? 0, rejected: g.rejected ?? 0, warmupRetries: g.warmupRetries ?? 0, timeouts: g.timeouts ?? 0 },
    lastError: latestError(e.lastError, g.lastError),
    restarts: e.restarts, startedAt, engineStartedAt: e.startedAt, readyAt: e.readyAt, loadMs: e.loadMs,
    deepseek: c ? {
      model: c.model, ready: c.upstreamReady, agents: c.agents, running: c.running, waiting: c.waiting,
      counters: { requests: c.requests, completed: c.completed, failed: c.failed, rejected: c.rejected },
      tokens: { input: c.inputTokens, cached: c.cachedTokens, output: c.outputTokens },
      lastError: c.lastError ? { kind: c.lastError.kind, at: c.lastError.at, status: c.lastError.status } : null,
      check: deepseek.check, spend: deepseek.spend, dailyCapUsd: deepseek.dailyCapUsd, estimatedUsage: c.estimatedUsage,
    } : null,
    updatedAt: new Date().toISOString(),
  };
}
