// Обновление веб-панели (console-core/update.mjs): что известно о новой версии, установка
// кнопкой и автообновлением под одним замком, перезапуск сервера отдельным процессом.

import { clearInstallPending } from "../console-core/install-finish.mjs";
import { currentVersion } from "../console-core/update.mjs";
import { dismissProblems, readProblems } from "../console-core/update-journal.mjs";
import { consoleHome } from "../console-core/paths.mjs";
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

// Узнанное о новой версии — на сутки; «нет связи» — только на время, за которое сеть могла появиться.
const UPDATE_TTL_MS = 24 * 3600_000;
export const OFFLINE_TTL_MS = 10 * 60_000;

/**
 * updater, restartAfterUpdate — подмены createPanel; partJobs() — доставка частей при запуске
 * ({ hold, resume } — forUpdate из server-voice.mjs и server-window.mjs);
 * later — отложенный запуск повтора без связи (подмена в тестах).
 */
export function createUpdate({ env, clock, tr }, { updater, restartAfterUpdate, partJobs, later = setTimeout }) {
  // Обновление панели (console-core/update.mjs): проверка с сетью — при запуске и не чаще
  // раза в сутки (auto-update.mjs) или по кнопке «Проверить»; страница берёт уже узнанное.
  // Установка — по кнопке (или сама, если владелец включил автообновление), затем перезапуск.
  let updateCache = null;   // { at, ttl, value }
  let checking = null;      // идущая проверка { result: промис }: одна на всех, кто спросил
  let updating = false;
  async function checkOnce() {
    try { return await updater.check({ fetch: true }); }
    catch (error) {
      // offline: true — нет связи с GitHub (говорит только update.mjs fetchUpdates), повтор скоро. Всё
      // иное (метка, права на папку, неизвестный сбой) само не пройдёт: причина словами, повтор через сутки.
      const key = typeof error?.key === "string" ? { errorKey: error.key, errorParams: error.params ?? {} } : {};
      return { supported: true, current: currentVersion(), latest: null, available: false, notes: "", target: null, failed: true, offline: error?.offline === true, error: messageOf(error, panelTranslator(env)), ...key };
    }
  }
  async function updateView(force) {
    if (!force && updateCache && clock() - updateCache.at < updateCache.ttl) return withAuto(updateCache.value);
    if (!checking) {
      const own = {};
      checking = own;
      own.result = checkOnce()
        // Пока шла проверка, встала новая версия (forgetKnown): её итог — о прежней, помнить нечего.
        .then((value) => { if (checking === own) remember(value); return value; })
        .finally(() => { if (checking === own) checking = null; });
    }
    return withAuto(await checking.result);
  }
  function remember(value) {
    const offline = value.failed === true && value.offline === true;
    updateCache = { at: clock(), ttl: offline ? OFFLINE_TTL_MS : UPDATE_TTL_MS, value };
    if (offline) retryWhenOnline();
    if (value.failed || value.supported === false) return;
    // Не записалось (нет места) — проверка всё равно удалась, не узнаем только её время.
    try { autoUpdater.markChecked(); } catch (error) { console.error(`update-check: ${error?.message ?? error}`); }
  }
  const forgetKnown = () => { updateCache = null; checking = null; };

  // Панель поднялась раньше сети: обычный цикл (auto-update.mjs) спросил бы снова через сутки. Без
  // связи тот же ход — проверка и, если включено, автообновление — повторяется сам, пока не ответит.
  let started = false;
  let retryTimer = null;
  function retryWhenOnline() {
    if (!started || retryTimer) return;
    retryTimer = later(() => {
      retryTimer = null;
      runAutoUpdate();
    }, OFFLINE_TTL_MS);
    retryTimer?.unref?.();
  }
  const runAutoUpdate = () => { autoUpdater.run().catch((error) => console.error(`auto-update: ${error?.message ?? error}`)); };
  /** Переключатель. Включили — проверка и установка сразу, в фоне; пауза после неудачи прежняя (auto-update.mjs). */
  function setAuto(on) {
    const auto = autoUpdater.setEnabled(on);
    if (auto) runAutoUpdate();
    return { auto };
  }
  function startAutoUpdate() {
    started = true;
    autoUpdater.start();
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
      await Promise.all(partJobs().map((part) => part.hold()));
      let result;
      try { result = await updater.apply(String(target ?? ""), { env }); }
      // Не встало — доставка частей повторяется, как прежде (если была запущена при старте).
      catch (error) { updating = false; for (const part of partJobs()) part.resume(); throw error; }
      forgetKnown();
      // Обновление встало, пусть и кнопкой, — начатая установка закончена. С оставшейся пометкой
      // следующее обновление поставилось бы само и при выключенном автообновлении.
      clearInstallPending(env);
      // Версия уже стоит; не начался перезапуск — сервер остаётся на прежней, страница скажет почему.
      try { await restartOnce(); } catch (error) { return { ...result, restarting: false, restartError: messageOf(error, panelTranslator(env)) }; }
      return { ...result, restarting: true };
    } finally { updating = false; }
  }
  // Автообновление (auto-update.mjs); запускает цикл только настоящий сервер.
  const autoUpdater = createAutoUpdater({ env, now: clock, check: () => updateView(true), install: installUpdate, busy: () => updating, log: (line) => console.error(line) });
  /** Что показать владельцу: что обновилось само и что само не встало. */
  function withAuto(value) {
    // Не встало — показываем, пока автообновление включено, обновление есть и стоит та же версия.
    const failure = autoUpdater.enabled() ? autoUpdater.failure() : null;
    const stuck = failure && value?.available && value.current === failure.from
      ? { version: failure.version, target: failure.target, error: messageOf(failure.key ? failure : { message: failure.error }, panelTranslator(env)) }
      : null;
    // Установка не закончена: причина, если не встало не из-за сети (иначе окно говорит про интернет).
    const pending = autoUpdater.installPending();
    const installPending = pending ? { error: pending.error ? messageOf(pending.key ? pending : { message: pending.error }, panelTranslator(env)) : "" } : null;
    // Обновление оборвалось или не вернулось до конца (update-journal.mjs) — пока не нажали «Понятно».
    const problems = readProblems(consoleHome(env)).map((problem) => messageOf(problem, panelTranslator(env)));
    return { ...value, checkedAt: autoUpdater.checkedAt(), installPending, problems, auto: autoUpdater.enabled(), autoNotice: autoUpdater.notice(value?.current ?? currentVersion()), autoFailed: stuck };
  }

  const routes = [
    ["GET", /^\/api\/update$/, () => updateView(false)],
    ["POST", /^\/api\/update\/check$/, () => updateView(true)],
    ["POST", /^\/api\/update$/, (body) => installUpdate(body?.target)],
    ["POST", /^\/api\/update\/notice\/dismiss$/, () => { autoUpdater.dismiss(); dismissProblems(consoleHome(env)); return { ok: true }; }],
    ["PUT", /^\/api\/update\/auto$/, (body) => setAuto(body?.auto === true)],
  ];

  return { isUpdating: () => updating, restartOnce, startAutoUpdate, routes };
}
