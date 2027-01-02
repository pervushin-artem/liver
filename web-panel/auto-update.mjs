// Проверка обновлений и автообновление. Проверка с сетью — при
// запуске панели и потом не чаще раза в сутки (не «несколько раз в день»), плюс кнопка
// «Проверить». Автообновление — переключатель в настройках, ПО УМОЛЧАНИЮ ВЫКЛЮЧЕНО: тогда
// обновление ставит только человек, кнопкой в шапке. Включено — всё новое ставится
// само тем же applyUpdate, что кнопка; что нового — в update-notice.json, панель после
// перезапуска показывает это, пока владелец не закроет. Исключение одно — переписанная история
// main (rewritten): это не «новее», а другая история, номер может пойти назад, и чужая запись в
// репозиторий выглядит так же. Её ставит только человек, прочитав об этом в окне обновления.
//
// Выключено — без нажатия заканчивается только уже начатое человеком: установка, которую прервала
// сеть (finishInstall ниже). Обновление, которое оборвалось, само лишь возвращает прежнюю версию
// (console-core/update-recover.mjs).
// Не встало (свои правки кода, нет сети, самопроверка) — сутки не пробуется никакое (каждая
// новая правка main — новая цель, по цели пауза не держалась бы), а окно обновления показывает причину,
// пока стоящая версия старее той, что не встала.

import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import { readJsonOrDefault, writeFileAtomic } from "../console-core/fsutil.mjs";
import { compareVersions } from "../console-core/version.mjs";
import { consoleHome } from "../console-core/paths.mjs";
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
 * dismiss, failure, markChecked, checkedAt }.
 */
export function createAutoUpdater({ env = process.env, check, install, busy = () => false, now = () => Date.now(), timers = { set: setTimeout, clear: clearTimeout }, log = () => {} } = {}) {
  const noticeFile = join(consoleHome(env), "update-notice.json");
  const failFile = join(consoleHome(env), "update-auto.json");
  const settingsFile = join(consoleHome(env), "update-settings.json");
  const checkFile = join(consoleHome(env), "update-check.json");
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
   * установки, а не автообновление, поэтому без настройки; цель — та же вершина main, что у
   * установщика (install-finish.mjs). Пометку снимает install: установилось — начатое закончено.
   * Нет сети — пометка остаётся, повтор через час; не встало по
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
    if (!info.available) { clearInstallPending(env); return { finished: info.current }; }
    if (failedRecently()) return { skipped: "failed-recently" };
    if (busy()) return { skipped: "busy" };
    try {
      await install(info.target);
      return { installed: info.target };
    } catch (error) {
      recordInstallFailure(env, error, new Date(now()));
      log(`установка до ${info.latest ?? info.target} не доделана: ${error?.message ?? error}`);
      return { failed: info.target, error: String(error?.message ?? error) };
    }
  }

  /** Проверка (она обновляет и то, что видит панель); автообновление — только если включено. */
  async function run() {
    const info = await check();
    if (installPending(env)) return finishInstall(info);
    if (!enabled()) return { skipped: "off" };
    if (!info?.available) return { skipped: "none" };
    if (info.rewritten) return { skipped: "rewritten" };
    // Владелец как раз обновляет кнопкой — не мешаем и не считаем это неудачей.
    if (busy()) return { skipped: "busy" };
    const failed = readJsonOrDefault(failFile);
    if (failed && now() - Date.parse(failed.at) < RETRY_AFTER_MS) return { skipped: "failed-recently" };
    // Записка — до установки: после неё сервер перезапускается и сказать будет некому.
    const note = (to) => writeFileAtomic(noticeFile, `${JSON.stringify({ from: info.current, to, notes: info.notes ?? "", at: new Date(now()).toISOString() }, null, 2)}\n`);
    note(info.latest);
    try {
      const result = await install(info.target);
      // Номер цели было не узнать заранее — теперь он известен: его назовёт поставленная версия.
      if (!info.latest) note(result?.to ?? null);
      rmSync(failFile, { force: true });
      return { installed: info.target };
    } catch (error) {
      rmSync(noticeFile, { force: true });
      const message = String(error?.message ?? error);
      // Ключ словаря — чтобы панель показала причину на своём языке (messageOf).
      const key = typeof error?.key === "string" ? { key: error.key, params: error.params ?? {} } : {};
      writeFileAtomic(failFile, `${JSON.stringify({ target: info.target, version: info.latest, from: info.current, error: message, ...key, at: new Date(now()).toISOString() }, null, 2)}\n`);
      log(`автообновление до ${info.latest ?? info.target} не встало: ${message}`);
      return { failed: info.target, error: message };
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
    /** Установка не закончена — фраза в шапке, причина в окне: {error?, key?, params?} или null. */
    installPending: () => installPendingState(env),
    stop() { if (timer) timers.clear(timer); timer = null; },
    /** Что нового в последнем автообновлении — пока владелец не закрыл. Только уже стоящая версия. */
    notice(current) {
      const n = readJsonOrDefault(noticeFile);
      return n && n.to && current && compareVersions(n.to, current) === 0 ? { from: String(n.from ?? ""), to: String(n.to), notes: String(n.notes ?? ""), at: String(n.at ?? "") } : null;
    },
    dismiss() { rmSync(noticeFile, { force: true }); },
    enabled,
    setEnabled(on) { writeFileAtomic(settingsFile, `${JSON.stringify({ auto: on === true }, null, 2)}\n`); return enabled(); },
    /** Обновление, которое само не встало: { version — номер или null, target, from — что стояло, error, at, key?, params? } или null. */
    failure() {
      const f = readJsonOrDefault(failFile);
      if (!f?.target) return null;
      return { version: f.version ? String(f.version) : null, target: String(f.target), from: String(f.from ?? ""), at: String(f.at ?? ""), error: String(f.error ?? ""), ...(typeof f.key === "string" ? { key: f.key, params: f.params ?? {} } : {}) };
    },
    exists: () => existsSync(noticeFile),
    /** GitHub ответил: момент последней удачной проверки переживает перезапуск — без связи карточка называет его. */
    markChecked() { writeFileAtomic(checkFile, `${JSON.stringify({ at: new Date(now()).toISOString() }, null, 2)}\n`); },
    /** Когда проверка удалась в последний раз (ISO) или null. */
    checkedAt() {
      const at = Date.parse(readJsonOrDefault(checkFile)?.at ?? "");
      return Number.isFinite(at) ? new Date(at).toISOString() : null;
    },
  };
}
