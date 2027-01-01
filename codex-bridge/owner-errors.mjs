// Ошибки — человеку: разлогин Codex (метка для панели и инструкция), лимит подписки, отказы app-server и локальной модели.
import { cloudErrorKind } from "../console-core/model-gateway/chat-completions.mjs";
import { serviceText } from "../console-core/service-text.mjs";
import { limitText } from "../console-core/usage-limit.mjs";
import { say, tr, voiceLanguage } from "./bridge-texts.mjs";
import { formatError, safeErrorForTelegram } from "./bridge-util.mjs";

// Разлогин Codex: пока оператор не войдёт заново, любой turn упрётся в ту же стену.
// Признак нужен ПАНЕЛИ: без него мост выглядит живым и «простаивающим», а на деле
// не может выполнить ни одной задачи — оператор узнаёт об этом, только написав боту.
// Сообщения берутся из живого отказа SDK (12.08.2026):
//   «Your access token could not be refreshed because your refresh token was revoked.
//    Please log out and sign in again.»
const AUTH_FAILURE_PATTERNS = [
  /refresh token was revoked/i,
  /could not be refreshed/i,
  /log out and sign in again/i,
  /please (?:run )?(?:codex )?login/i,
  /unauthorized/i,
  /invalid[ _-]?api[ _-]?key/i,
  /\b401\b/,
];

export function isAuthFailure(error) {
  const text = formatError(error);
  return AUTH_FAILURE_PATTERNS.some((pattern) => pattern.test(text));
}

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createOwnerErrors(bridge) {
  const { local, localModel, state } = bridge;

  // Метку «нужен вход» ставит узнанный разлогин, а снимает только доказательство, что сервер принял
  // вход (loginAccepted): сбой сети, app-server или прерванный ход о входе ничего не говорят.

  /** Отметить разлогин в state. Возвращает true, если состояние изменилось. */
  function noteAuthFailure(error) {
    // Агент на локальной модели входа не имеет: 401 — это отозванный ключ шлюза. Новый ключ мост
    // возьмёт к следующему ходу сам; метки «нужен вход» для панели нет.
    if (localModel) {
      if (isAuthFailure(error)) local.keyStale = true;
      return false;
    }
    if (!isAuthFailure(error)) return false;
    const already = Boolean(state.authFailure);
    state.authFailure = { at: new Date().toISOString(), message: formatError(error).slice(0, 300) };
    if (!already) console.error("[auth] Авторизация Codex недействительна — нужен повторный вход оператора.");
    return !already;
  }

  /** Сервер принял вход: ход завершён или отказ — лимит подписки (его считают только вошедшему). */
  function loginAccepted() {
    if (!state.authFailure) return;
    state.authFailure = null;
    console.log("[auth] Авторизация восстановлена.");
  }

  let lastLoginHelpAt = 0;

  /** Текст об ошибке для человека. Разлогин — инструкция (не чаще раза в 30 минут). */
  function errorForOwner(error) {
    if (error?.localNotice) return serviceText(formatError(error), tr);
    // app-server завершился, не ответил вовремя, не запущен, не поднялся (appServerError).
    if (error?.appServerKind) return say(`codex.appserver.${error.appServerKind}`);
    // Облачный поставщик (DeepSeek) ответил ошибкой — вид её ставит шлюз (liver_cloud_<вид>).
    const cloudKind = localModel ? cloudErrorKind(formatError(error)) : null;
    if (cloudKind) return serviceText(tr(`codex.cloud.error.${cloudKind}`), tr);
    if (localModel && isAuthFailure(error)) return say("codex.local.key_renewed");
    if (!isAuthFailure(error)) return say("codex.error", { error: safeErrorForTelegram(error) });
    const now = Date.now();
    if (now - lastLoginHelpAt < 30 * 60_000) return say("codex.login.still");
    lastLoginHelpAt = now;
    return say("codex.login.telegram");
  }

  /** Лимит подписки — человеку по-человечески: до какого времени и что делать (console-core/usage-limit.mjs). */
  function limitForOwner(limit) {
    return serviceText(limitText(tr, { engine: "codex", until: limit.until }, { kind: "telegram", lang: voiceLanguage() }), tr);
  }

  return {
    errorForOwner, limitForOwner, loginAccepted, noteAuthFailure,
  };
}
