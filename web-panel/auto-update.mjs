// Проверка обновлений и автообновление (владелец, 16.12.2026). Проверка с сетью — при
// запуске панели и потом не чаще раза в сутки (не «несколько раз в день»), плюс кнопка
// «Проверить». Автообновление — переключатель в настройках, ПО УМОЛЧАНИЮ ВЫКЛЮЧЕНО: тогда
// любое обновление (исправление 1.1.x и новая версия 1.2) владелец видит полосой и ставит
// кнопкой. Включено — исправления своей версии (1.1.x) ставятся сами тем же applyUpdate,
// что кнопка; что исправлено — в update-notice.json, панель после перезапуска показывает
// это, пока владелец не закроет. Новая версия сама не ставится никогда. Не встало (свои
// правки кода, нет сети, самопроверка) — то же исправление не пробуется сутки, а полоса
// показывает причину.

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "../console-core/fsutil.mjs";
import { consoleHome } from "../console-core/paths.mjs";

const FIRST_MS = 60_000;          // после запуска: служба и окно уже поднялись
const EVERY_MS = 24 * 3600_000;   // панель не перезапускали — раз в сутки
const RETRY_AFTER_MS = 24 * 3600_000;

const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };

/**
 * check() — проверка с сетью (вид updateView); install(tag) — поставить и перезапуститься
 * (как кнопка: тот же замок «уже обновляется»). Возвращает { run, start, stop, notice,
 * dismiss, failure }.
 */
export function createAutoUpdater({ env = process.env, check, install, now = () => Date.now(), timers = { set: setTimeout, clear: clearTimeout }, log = () => {} } = {}) {
  const noticeFile = join(consoleHome(env), "update-notice.json");
  const failFile = join(consoleHome(env), "update-auto.json");
  const settingsFile = join(consoleHome(env), "update-settings.json");
  let timer = null;
  const enabled = () => readJson(settingsFile)?.auto === true;

  /** Проверка (она обновляет и то, что видит панель); автообновление — только если включено. */
  async function run() {
    const info = await check();
    if (!enabled()) return { skipped: "off" };
    if (!info?.patchTag) return { skipped: "none" };
    const failed = readJson(failFile);
    if (failed?.tag === info.patchTag && now() - Date.parse(failed.at) < RETRY_AFTER_MS) return { skipped: "failed-recently" };
    // Записка — до установки: после неё сервер перезапускается и сказать будет некому.
    const notice = { from: info.current, to: info.patchVersion, notes: info.patchNotes ?? "", at: new Date(now()).toISOString() };
    writeFileAtomic(noticeFile, `${JSON.stringify(notice, null, 2)}\n`);
    try {
      await install(info.patchTag);
      rmSync(failFile, { force: true });
      return { installed: info.patchTag };
    } catch (error) {
      rmSync(noticeFile, { force: true });
      const message = String(error?.message ?? error);
      writeFileAtomic(failFile, `${JSON.stringify({ tag: info.patchTag, version: info.patchVersion, error: message, at: new Date(now()).toISOString() }, null, 2)}\n`);
      log(`автообновление до ${info.patchVersion} не встало: ${message}`);
      return { failed: info.patchTag, error: message };
    }
  }

  const schedule = (ms) => {
    timer = timers.set(async () => {
      try { await run(); } catch (error) { log(`автообновление: ${error?.message ?? error}`); }
      schedule(EVERY_MS);
    }, ms);
    timer?.unref?.();
  };

  return {
    run,
    start() { if (!timer) schedule(FIRST_MS); },
    stop() { if (timer) timers.clear(timer); timer = null; },
    /** Что исправлено последним автообновлением — пока владелец не закрыл. Только уже стоящая версия. */
    notice(current) {
      const n = readJson(noticeFile);
      return n && n.to === current ? { from: String(n.from ?? ""), to: String(n.to), notes: String(n.notes ?? ""), at: String(n.at ?? "") } : null;
    },
    dismiss() { rmSync(noticeFile, { force: true }); },
    enabled,
    setEnabled(on) { writeFileAtomic(settingsFile, `${JSON.stringify({ auto: on === true }, null, 2)}\n`); return enabled(); },
    /** Исправление, которое само не встало: { version, error } или null. */
    failure() {
      const f = readJson(failFile);
      return f?.tag ? { tag: String(f.tag), version: String(f.version ?? ""), error: String(f.error ?? "") } : null;
    },
    exists: () => existsSync(noticeFile),
  };
}
