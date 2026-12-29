// Обновление веб-панели (console-core/update.mjs): что известно о новой версии, установка
// кнопкой и автообновлением под одним замком, перезапуск сервера отдельным процессом.

import { compareVersions, currentVersion } from "../console-core/update.mjs";
import { messageOf, panelTranslator } from "../console-core/i18n.mjs";
import { createAutoUpdater } from "./auto-update.mjs";
import { launchRestartHelper } from "./restart-launch.mjs";
import { HttpError } from "./server-errors.mjs";

/**
 * После обновления и по кнопке «Включить новую версию»: перезапуск отдельным процессом
 * (web-panel/restart.mjs). Сервер выходит, только когда помощник точно запущен
 * (web-panel/restart-launch.mjs); не запустился — исключение, сервер работает дальше.
 */
export async function restartPanelProcess({ env = process.env } = {}) {
  await launchRestartHelper({ env, serverPid: process.pid });
  setTimeout(() => process.exit(0), 300);
}

/** updater, restartAfterUpdate — подмены createPanel; voiceJobs — forUpdate из server-voice.mjs. */
export function createUpdate({ env, clock, tr }, { updater, restartAfterUpdate, voiceJobs }) {
  // Обновление панели (console-core/update.mjs): проверка с сетью — при запуске и не чаще
  // раза в сутки (auto-update.mjs) или по кнопке «Проверить»; страница берёт уже узнанное.
  // Установка — по кнопке (или сама, если владелец включил автообновление), затем перезапуск.
  const UPDATE_TTL_MS = 24 * 3600_000;
  let updateCache = null;
  let updating = false;
  async function updateView(force) {
    if (!force && updateCache && clock() - updateCache.at < UPDATE_TTL_MS) return withAuto(updateCache.value);
    let value;
    try { value = await updater.check({ fetch: true }); }
    catch (error) {
      // offline: false — GitHub ответил, но git отказал (метка, права на папку): причина словами
      // панели, повтор через сутки; иначе — «нет связи с GitHub» (update.mjs fetchUpdates).
      const key = typeof error?.key === "string" ? { errorKey: error.key, errorParams: error.params ?? {} } : {};
      value = { supported: true, current: currentVersion(), latest: null, available: false, notes: "", target: null, failed: true, offline: error?.offline !== false, error: messageOf(error, panelTranslator(env)), ...key };
    }
    updateCache = { at: clock(), value };
    return withAuto(value);
  }
  // Перезапуск один за раз: второе нажатие ждёт того же помощника, а не запускает второго.
  let restartJob = null;
  function restartOnce() {
    restartJob ??= Promise.resolve().then(() => restartAfterUpdate({ env })).catch((error) => { restartJob = null; throw error; });
    return restartJob;
  }
  /** Поставить версию и перезапуститься — кнопкой и автообновлением, под одним замком. */
  async function installUpdate(target) {
    if (updating) throw new HttpError(409, tr("update.running"));
    updating = true;
    try {
      // Обновление само ставит части новой версии (update.mjs) — в ту же папку; идущую установку дожидаемся.
      const voiceDone = voiceJobs.hold();
      if (voiceDone) await voiceDone;
      let result;
      try { result = await updater.apply(String(target ?? ""), { env }); }
      // Не встало — распознавание повторяется, как прежде (если повтор был запущен при старте).
      catch (error) { updating = false; voiceJobs.resume(); throw error; }
      updateCache = null;
      // Версия уже стоит; не начался перезапуск — сервер остаётся на прежней, страница скажет почему.
      try { await restartOnce(); } catch (error) { return { ...result, restarting: false, restartError: messageOf(error, panelTranslator(env)) }; }
      return { ...result, restarting: true };
    } finally { updating = false; }
  }
  // Исправления своей версии — сами (auto-update.mjs); запускает цикл только настоящий сервер.
  const autoUpdater = createAutoUpdater({ env, now: clock, check: () => updateView(true), install: installUpdate, busy: () => updating, log: (line) => console.error(line) });
  /** Что показать владельцу: записка о поставленном исправлении и не вставшее исправление. */
  function withAuto(value) {
    // Не встало — показываем, пока автообновление включено и стоит версия старее той, что не встала.
    const failure = autoUpdater.enabled() ? autoUpdater.failure() : null;
    const stuck = failure && value?.patchTarget && compareVersions(value.current, failure.version) < 0
      ? { version: failure.version, error: messageOf(failure.key ? failure : { message: failure.error }, panelTranslator(env)) }
      : null;
    // Установка не закончена: причина, если не встало не из-за сети (иначе полоса про интернет).
    const pending = autoUpdater.installPending();
    const installPending = pending ? { error: pending.error ? messageOf(pending.key ? pending : { message: pending.error }, panelTranslator(env)) : "" } : null;
    return { ...value, installPending, auto: autoUpdater.enabled(), autoNotice: autoUpdater.notice(value?.current ?? currentVersion()), autoFailed: stuck };
  }

  const routes = [
    ["GET", /^\/api\/update$/, () => updateView(false)],
    ["POST", /^\/api\/update\/check$/, () => updateView(true)],
    ["POST", /^\/api\/update$/, (body) => installUpdate(body?.target)],
    ["POST", /^\/api\/update\/notice\/dismiss$/, () => { autoUpdater.dismiss(); return { ok: true }; }],
    ["PUT", /^\/api\/update\/auto$/, (body) => ({ auto: autoUpdater.setEnabled(body?.auto === true) })],
  ];

  return { isUpdating: () => updating, restartOnce, startAutoUpdate: () => autoUpdater.start(), routes };
}
