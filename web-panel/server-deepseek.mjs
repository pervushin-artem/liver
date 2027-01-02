// DeepSeek в веб-панели (console-core/deepseek.mjs): ключ, согласие, модель, предел расходов,
// проверка ключа через демон сервера моделей; отзыв ключа шлюза агента.

import {
  deepseekSettings, disableDeepseek, enableDeepseek, readDeepseekCatalog, setDeepseekCap, setDeepseekModel,
} from "../console-core/deepseek.mjs";
import { modelServerWanted } from "../console-core/model-server/index.mjs";
import { engineOf, isEngine } from "../console-core/engines.mjs";
import { HttpError } from "./server-errors.mjs";

/** deepseekRoutes, localModels — подмены createPanel; elevateIfEnrolled — server-guard.mjs. */
export function createDeepseek({ env, tr, platform, loadOrEmpty }, { deepseekRoutes, localModels, elevateIfEnrolled }) {
  // DeepSeek (console-core/deepseek.mjs): ключ — поле только для записи (назад не отдаётся ни
  // здесь, ни в журнале), согласие, модель, предел расходов, проверка ключа через демон сервера
  // моделей (ключ читает только он). Сохранить ключ и включить — под кодом 2FA, если она включена.
  const deepseek = deepseekRoutes;
  function deepseekView() {
    const settings = deepseekSettings(env);
    const catalog = readDeepseekCatalog();
    let server = null;
    try { server = localModels.server(env); } catch { server = null; }
    let agents = 0;
    try { agents = loadOrEmpty().agents.filter((a) => isEngine(a.engine) && engineOf(a.engine).modelSource === "api").length; } catch { agents = 0; }
    return {
      platform,
      keySaved: deepseek.hasKey({ env }),
      enabled: settings.enabled, consentOutdated: settings.consentOutdated === true, consentAt: settings.consentAt, model: settings.model, dailyCapUsd: settings.dailyCapUsd,
      catalog: { checkedAt: catalog.checkedAt, source: catalog.sources[0], currency: catalog.currency, peak: catalog.peak,
        models: catalog.models.map(({ id, label, contextTokens, pricePer1M }) => ({ id, label, contextTokens, pricePer1M })) },
      running: server?.running === true,
      // Из демона: готов ли шлюз, последняя проверка ключа, расход за сутки, последняя ошибка — без ключа.
      status: server?.status?.deepseek ?? null,
      agents,
    };
  }
  async function deepseekApply() {
    // Демон нужен — поднять; работает — перечитать настройку (и ключ); не нужен — остановить.
    if (!modelServerWanted(env)) { try { await deepseek.stop(env); } catch { /* не остановился — причина в его журнале (stopModelServer), в ответе — running */ } return; }
    if (deepseek.alive(env)) { try { await deepseek.reload(env); } catch { /* перечитает при следующем пульсе */ } }
    else deepseek.ensure(env);
  }
  // Согласие на агента снято (удалён, ушёл с DeepSeek): работающий демон перечитывает
  // настройку и отзывает его ключ шлюза сразу. Не работает — отзывать нечего, поднимать незачем.
  async function deepseekRevoke() {
    if (deepseek.alive(env)) { try { await deepseek.reload(env); } catch { /* демон и сам не пустит: согласие он читает на ходу */ } }
  }
  const deepseekError = (error) => new HttpError(400, error?.key ? tr(error.key, error.params) : String(error?.message ?? error));

  const routes = [
    ["GET", /^\/api\/deepseek$/, () => deepseekView()],
    ["POST", /^\/api\/deepseek\/key$/, async (body, _, session) => {
      elevateIfEnrolled(session);
      try { deepseek.writeKey(String(body?.key ?? ""), { env }); } catch (error) { throw deepseekError(error); }
      await deepseekApply();
      return deepseekView();
    }],
    ["POST", /^\/api\/deepseek\/enable$/, async (body, _, session) => {
      elevateIfEnrolled(session);
      try { enableDeepseek({ env, consent: body?.consent === true, model: body?.model == null ? null : String(body.model), keySaved: deepseek.hasKey({ env }) }); } catch (error) { throw deepseekError(error); }
      await deepseekApply();
      return deepseekView();
    }],
    ["POST", /^\/api\/deepseek\/disable$/, async () => { disableDeepseek({ env }); await deepseekApply(); return deepseekView(); }],
    ["POST", /^\/api\/deepseek\/remove$/, async () => { disableDeepseek({ env }); deepseek.removeKey({ env }); await deepseekApply(); return deepseekView(); }],
    // Предел дня: опустить — без кода (это сужение), поднять или снять — под кодом 2FA, как
    // включение: это разрешение тратить больше денег владельца.
    ["PUT", /^\/api\/deepseek\/cap$/, async (body, _, session) => {
      const current = deepseekSettings(env).dailyCapUsd;
      const raw = body?.dailyCapUsd ?? null;
      const next = raw === null || raw === "" ? null : Number(raw);
      // Без предела было — любой предел сужение; снять предел или поднять его — расширение.
      const widens = next === null ? current !== null : current !== null && Number.isFinite(next) && next > current;
      if (widens) elevateIfEnrolled(session);
      try { setDeepseekCap(raw, { env }); } catch (error) { throw deepseekError(error); }
      await deepseekApply();
      return deepseekView();
    }],
    // Другая модель — другая цена (и другая модель получает данные): под кодом 2FA.
    ["PUT", /^\/api\/deepseek\/model$/, async (body, _, session) => {
      elevateIfEnrolled(session);
      try { setDeepseekModel(String(body?.model ?? ""), { env }); } catch (error) { throw deepseekError(error); }
      await deepseekApply();
      return deepseekView();
    }],
    // Проверить ключ: демон спрашивает баланс DeepSeek (без токенов модели).
    ["POST", /^\/api\/deepseek\/check$/, async () => {
      if (!deepseekSettings(env).enabled) throw new HttpError(409, tr("deepseek.check.need_enable"));
      if (!deepseek.alive(env)) { deepseek.ensure(env); throw new HttpError(409, tr("deepseek.check.starting")); }
      try { await deepseek.check(env); } catch (error) { throw new HttpError(409, error?.key ? tr(error.key, error.params) : tr("deepseek.check.starting")); }
      return deepseekView();
    }],
  ];

  return { deepseekRevoke, routes };
}
