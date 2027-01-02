// Проверка обновлений и автообновление. Проверка с сетью — при
// запуске панели и потом не чаще раза в сутки (не «несколько раз в день»), плюс кнопка
// «Проверить». Автообновление — переключатель в настройках, ПО УМОЛЧАНИЮ ВЫКЛЮЧЕНО: тогда
// любое обновление (мелкое 1.3052 → 1.3060 и новая версия 2.0000) владелец видит полосой и
// ставит кнопкой. Включено — мелкие обновления (правки main в своём старшем номере) ставятся
// сами тем же applyUpdate, что кнопка; что исправлено — в update-notice.json, панель после
// перезапуска показывает это, пока владелец не закроет. Новая версия сама не ставится никогда.
// Не встало (свои правки кода, нет сети, самопроверка) — сутки не пробуется никакое (каждая
// новая правка main — новая цель, по цели пауза не держалась бы), а полоса показывает причину,
// пока стоящая версия старее той, что не встала. Встала, но не заработала и вернулась прежняя
// (console-core/update-trial.mjs) — эту правку сама панель больше не ставит, только кнопка.

import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import { readJsonOrDefault, writeFileAtomic } from "../console-core/fsutil.mjs";
import { compareVersions } from "../console-core/version.mjs";
import { consoleHome } from "../console-core/paths.mjs";
import { rejectedVersion } from "../console-core/update-trial.mjs";
import { clearInstallPending, installPending, installPendingState, recordInstallFailure } from "../console-core/install-finish.mjs";

const FIRST_MS = 60_000;          // после запуска: служба и окно уже поднялись
const EVERY_MS = 24 * 3600_000;   // панель не перезапускали — раз в сутки
const RETRY_AFTER_MS = 24 * 3600_000;
// Установка не закончена (console-core/install-finish.mjs): сразу после запуска и потом раз в час,
// пока мешает сеть; не встало по иной причине — раз в сутки.
const PENDING_FIRST_MS = 5_000;
const PENDING_EVERY_MS = 3600_000;

/**
 * check() — проверка с сетью (вид updateView); install(target) — поставить и перезапуститься
 * (как кнопка: тот же замок «уже обновляется»). Возвращает { run, start, stop, notice,
 * dismiss, failure }.
 */
export function createAutoUpdater({ env = process.env, check, install, busy = () => false, now = () => Date.now(), timers = { set: setTimeout, clear: clearTimeout }, log = () => {} } = {}) {
  const noticeFile = join(consoleHome(env), "update-notice.json");
  const failFile = join(consoleHome(env), "update-auto.json");
  const settingsFile = join(consoleHome(env), "update-settings.json");
  let timer = null;
  const enabled = () => readJsonOrDefault(settingsFile)?.auto === true;
  /** Установку не доделало не из-за сети меньше суток назад. */
  const failedRecently = () => {
    const at = Date.parse(installPendingState(env)?.failedAt ?? "");
    return Number.isFinite(at) && now() - at < RETRY_AFTER_MS;
  };
  /** Повтор через час — только пока мешает сеть; после иной неудачи — как обычно, раз в сутки. */
  const nextMs = (first) => (installPending(env) && !failedRecently() ? (first ? PENDING_FIRST_MS : PENDING_EVERY_MS) : (first ? FIRST_MS : EVERY_MS));

  /**
   * Установка не дошла до последней правки (сеть пропала после раскладки): доделать — это часть
   * установки, а не автообновление, поэтому без настройки. Только в своём старшем номере (новая
   * версия — по-прежнему кнопкой). Нет сети — пометка остаётся, повтор через час; не встало по
   * другой причине (и проверка, которая отказала не из-за сети: метка, права на папку) — причина
   * в пометке и пауза сутки, как у автообновления.
   */
  async function finishInstall(info) {
    // Не из-за сети: fetch отказал (метка, права) или git не читает папку — как у install-finish.mjs.
    const refused = info?.failed && info.offline !== true
      ? { message: info.error ?? "", key: info.errorKey, params: info.errorParams }
      : info && !info.failed && info.supported === false
        ? (info.problem ? { message: info.problem, key: "update.git_broken", params: { error: info.problem } } : { message: "not a git install", key: "update.not_git", params: {} })
        : null;
    if (refused) {
      if (failedRecently()) return { skipped: "failed-recently" };
      recordInstallFailure(env, refused, new Date(now()));
      log(`установка не доделана: ${refused.message}`);
      return { failed: null, error: String(refused.message) };
    }
    if (!info || info.failed) return { skipped: "offline" };
    if (failedRecently()) return { skipped: "failed-recently" };
    // Цель — последняя правка своего старшего номера; номер вершины не узнать или main
    // переписан — сама вершина, как ставит и установщик (install-finish.mjs).
    const target = info.patchTarget ?? (info.available && (info.rewritten || !info.latest) ? info.target : null);
    if (!info.available || !target || rejectedVersion(consoleHome(env), target)) { clearInstallPending(env); return { finished: info.current }; }
    if (busy()) return { skipped: "busy" };
    try {
      await install(target);
      clearInstallPending(env);
      return { installed: target };
    } catch (error) {
      recordInstallFailure(env, error, new Date(now()));
      log(`установка до ${info.patchVersion} не доделана: ${error?.message ?? error}`);
      return { failed: target, error: String(error?.message ?? error) };
    }
  }

  /** Проверка (она обновляет и то, что видит панель); автообновление — только если включено. */
  async function run() {
    const info = await check();
    if (installPending(env)) return finishInstall(info);
    if (!enabled()) return { skipped: "off" };
    if (!info?.patchTarget) return { skipped: "none" };
    if (rejectedVersion(consoleHome(env), info.patchTarget)) return { skipped: "rejected" };
    // Владелец как раз обновляет кнопкой — не мешаем и не считаем это неудачей.
    if (busy()) return { skipped: "busy" };
    const failed = readJsonOrDefault(failFile);
    if (failed && now() - Date.parse(failed.at) < RETRY_AFTER_MS) return { skipped: "failed-recently" };
    // Записка — до установки: после неё сервер перезапускается и сказать будет некому.
    const notice = { from: info.current, to: info.patchVersion, notes: info.patchNotes ?? "", at: new Date(now()).toISOString() };
    writeFileAtomic(noticeFile, `${JSON.stringify(notice, null, 2)}\n`);
    try {
      await install(info.patchTarget);
      rmSync(failFile, { force: true });
      return { installed: info.patchTarget };
    } catch (error) {
      rmSync(noticeFile, { force: true });
      // Прошлая версия ещё на испытании или ставит кто-то другой: это не неудача этой версии.
      if (error?.key === "update.busy") return { skipped: "busy" };
      const message = String(error?.message ?? error);
      // Ключ словаря — чтобы панель показала причину на своём языке (messageOf).
      const key = typeof error?.key === "string" ? { key: error.key, params: error.params ?? {} } : {};
      writeFileAtomic(failFile, `${JSON.stringify({ target: info.patchTarget, version: info.patchVersion, error: message, ...key, at: new Date(now()).toISOString() }, null, 2)}\n`);
      log(`автообновление до ${info.patchVersion} не встало: ${message}`);
      return { failed: info.patchTarget, error: message };
    }
  }

  const schedule = (ms) => {
    timer = timers.set(async () => {
      try { await run(); } catch (error) { log(`автообновление: ${error?.message ?? error}`); }
      schedule(nextMs(false));
    }, ms);
    timer?.unref?.();
  };

  return {
    run,
    start() { if (!timer) schedule(nextMs(true)); },
    /** Установка не закончена — полоса в панели: {error?, key?, params?} или null. */
    installPending: () => installPendingState(env),
    stop() { if (timer) timers.clear(timer); timer = null; },
    /** Что исправлено последним автообновлением — пока владелец не закрыл. Только уже стоящая версия. */
    notice(current) {
      const n = readJsonOrDefault(noticeFile);
      return n && n.to && current && compareVersions(n.to, current) === 0 ? { from: String(n.from ?? ""), to: String(n.to), notes: String(n.notes ?? ""), at: String(n.at ?? "") } : null;
    },
    dismiss() { rmSync(noticeFile, { force: true }); },
    enabled,
    setEnabled(on) { writeFileAtomic(settingsFile, `${JSON.stringify({ auto: on === true }, null, 2)}\n`); return enabled(); },
    /** Обновление, которое само не встало: { version, error, at, key?, params? } или null. */
    failure() {
      const f = readJsonOrDefault(failFile);
      if (!f?.version) return null;
      return { version: String(f.version), at: String(f.at ?? ""), error: String(f.error ?? ""), ...(typeof f.key === "string" ? { key: f.key, params: f.params ?? {} } : {}) };
    },
    exists: () => existsSync(noticeFile),
  };
}
