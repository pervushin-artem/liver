// Установка доводит программу до последней правки (владелец, 29.12.2026: «установка требует
// интернета — панель без сети всё равно бесполезна»). Установщики собираются изредка, а каждая
// правка main — +0.0001 (code-version.mjs), поэтому в конце установки — то же обновление, что
// кнопкой (update.mjs), до вершины main.
//
// Сеть проверяют установщики до того, как что-то разложить (Windows — install/package/
// check-online.ps1, Linux и macOS — place.sh): без неё установка не начинается, и
// человек видит «Для установки нужен интернет…». Если сеть пропала уже после раскладки, копия
// рабочая (она с метки выпуска), но установка помечена незаконченной (install-update.json в
// каталоге панели): панель при запуске первым делом повторяет обновление (web-panel/auto-update.mjs)
// и, пока не вышло, говорит об этом полосой.
//
// Запуск установщиком — install/finish-install.mjs.

import { rmSync } from "node:fs";
import { join } from "node:path";

import { readJsonOrDefault, writeFileAtomic } from "./fsutil.mjs";
import { panelTranslator, TextError } from "./i18n.mjs";
import { consoleHome } from "./paths.mjs";

const pendingFile = (env) => join(consoleHome(env), "install-update.json");

/** Установка ещё не дошла до последней правки. */
export const installPending = (env = process.env) => readJsonOrDefault(pendingFile(env))?.pending === true;

/** Пометка с последней неудачей: {pending, at, failedAt?, error?, key?, params?} или null. */
export function installPendingState(env = process.env) {
  const state = readJsonOrDefault(pendingFile(env));
  return state?.pending === true ? state : null;
}

/** Доделать не вышло не из-за сети (самопроверка, npm): причина и время — для паузы и полосы. */
export function recordInstallFailure(env, error, now = new Date()) {
  const state = installPendingState(env) ?? { pending: true, at: now.toISOString() };
  const key = typeof error?.key === "string" ? { key: error.key, params: error.params ?? {} } : { key: undefined, params: undefined };
  writeFileAtomic(pendingFile(env), `${JSON.stringify({ ...state, failedAt: now.toISOString(), error: String(error?.message ?? error), ...key }, null, 2)}\n`);
}

export function markInstallPending(env = process.env, now = new Date()) {
  writeFileAtomic(pendingFile(env), `${JSON.stringify({ pending: true, at: now.toISOString() }, null, 2)}\n`);
}

export function clearInstallPending(env = process.env) {
  rmSync(pendingFile(env), { force: true });
}

/**
 * Пометить установку незаконченной, обновить до последней правки, снять пометку. Возвращает
 * {ok, to?, reason?, error?}: reason "offline" — GitHub не ответил (панель повторит через час),
 * "failed" — не встало по другой причине (fetch отказал не из-за сети, git не читает папку,
 * обновление не прошло): причина записана в пометку, панель повторит через сутки, а не сразу.
 * Пометка снимается только при успехе.
 */
export async function finishInstall({ env = process.env, update } = {}) {
  markInstallPending(env);
  const { checkForUpdate, applyUpdate } = update ?? await import("./update.mjs");
  const tr = panelTranslator(env);
  const text = (error) => (error?.key ? tr(error.key, error.params ?? {}) : String(error?.message ?? error));
  const failed = (error) => { recordInstallFailure(env, error); return { ok: false, reason: "failed", error: text(error) }; };
  let info;
  try { info = await checkForUpdate({ fetch: true }); }
  catch (error) {
    if (error?.offline === false) return failed(error);
    return { ok: false, reason: "offline", error: text(error) };
  }
  // Не клон или git папку не читает (чужой владелец — «dubious ownership»): «готово» было бы
  // неправдой — копия осталась бы на версии установщика молча.
  if (!info.supported) return failed(info.problem ? new TextError("update.git_broken", { error: info.problem }) : new TextError("update.not_git"));
  if (!info.available) { clearInstallPending(env); return { ok: true, to: info.current }; }
  try {
    const result = await applyUpdate(info.target, { env });
    clearInstallPending(env);
    return { ok: true, to: result.to };
  } catch (error) {
    return failed(error);
  }
}
