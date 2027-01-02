// Ошибки — человеку: разлогин Codex (метка для панели и инструкция), лимит подписки, отказы app-server и локальной модели.
import { codexLoginRefusal } from "../console-core/codex-login.mjs";
import { cloudErrorKind } from "../console-core/model-gateway/chat-completions.mjs";
import { serviceText } from "../console-core/service-text.mjs";
import { limitText } from "../console-core/usage-limit.mjs";
import { say, tr, voiceLanguage } from "./bridge-texts.mjs";
import { formatError, safeErrorForTelegram } from "./bridge-util.mjs";

// Разлогин Codex: пока оператор не войдёт заново, любой turn упрётся в ту же стену.
// Признак нужен ПАНЕЛИ: без него мост выглядит живым и «простаивающим», а на деле
// не может выполнить ни одной задачи — оператор узнаёт об этом, только написав боту.
// Ответ сервера без слов самого Codex (те — codexLoginRefusal).
const AUTH_FAILURE_PATTERNS = [
  /please (?:run )?(?:codex )?login/i,
  /unauthorized/i,
  /invalid[ _-]?api[ _-]?key/i,
  /\b401\b/,
];

export function isAuthFailure(error) {
  const text = formatError(error);
  return codexLoginRefusal(text) !== null || AUTH_FAILURE_PATTERNS.some((pattern) => pattern.test(text));
}

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createOwnerErrors(bridge) {
  const { local, localModel, state } = bridge;

  // Метку «нужен вход» ставит узнанный разлогин, а снимает только доказательство, что сервер принял
  // вход (loginAccepted): сбой сети, app-server или прерванный ход о входе ничего не говорят. Метку с
  // restart (сменили аккаунт, а app-server держит прежний) снимает ещё и новый app-server (loginReread).

  /** Отметить разлогин в state. Возвращает true, если состояние изменилось. */
  function noteAuthFailure(error) {
    // Агент на локальной модели входа не имеет: 401 — это отозванный ключ шлюза. Новый ключ мост
    // возьмёт к следующему ходу сам; метки «нужен вход» для панели нет.
    if (localModel) {
      if (isAuthFailure(error)) local.keyStale = true;
      return false;
    }
    if (!isAuthFailure(error)) return false;
    const restart = codexLoginRefusal(formatError(error)) === "restart";
    const already = Boolean(state.authFailure) && Boolean(state.authFailure.restart) === restart;
    state.authFailure = { at: new Date().toISOString(), message: formatError(error).slice(0, 300), ...(restart ? { restart } : {}) };
    if (!already) console.error(restart ? "[auth] Вход в ChatGPT на этом компьютере сменился, а Codex держит прежний — нужен перезапуск агента." : "[auth] Авторизация Codex недействительна — нужен повторный вход оператора.");
    return !already;
  }

  /** Поднят новый app-server: вход он прочитал заново, прежний аккаунт ему не помеха. true — метка снята. */
  function loginReread() {
    if (!state.authFailure?.restart) return false;
    state.authFailure = null;
    return true;
  }

  /** Сервер принял вход: ход завершён или отказ — лимит подписки (его считают только вошедшему). */
  function loginAccepted() {
    if (!state.authFailure) return;
    state.authFailure = null;
    console.log("[auth] Авторизация восстановлена.");
  }

  let lastLoginHelpAt = 0;

  /** Текст об ошибке для человека. Разлогин — инструкция (не чаще раза в 30 минут); сменили аккаунт — перезапустить. */
  function errorForOwner(error) {
    if (error?.localNotice) return serviceText(formatError(error), tr);
    // app-server завершился, не ответил вовремя, не запущен, не поднялся (appServerError).
    if (error?.appServerKind) return say(`codex.appserver.${error.appServerKind}`);
    // Облачный поставщик (DeepSeek) ответил ошибкой — вид её ставит шлюз (liver_cloud_<вид>).
    const cloudKind = localModel ? cloudErrorKind(formatError(error)) : null;
    if (cloudKind) return serviceText(tr(`codex.cloud.error.${cloudKind}`), tr);
    if (localModel && isAuthFailure(error)) return say("codex.local.key_renewed");
    if (!isAuthFailure(error)) return say("codex.error", { error: safeErrorForTelegram(error) });
    if (codexLoginRefusal(formatError(error)) === "restart") return say("codex.login.restart");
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
    errorForOwner, limitForOwner, loginAccepted, loginReread, noteAuthFailure,
  };
}
