// Второй фактор и сверка доступа в веб-панели: режим изменения доступа по коду, указания
// агенту под кодом, включение 2FA из панели (QR), сводка списка доступа агента.

import { createRequire } from "node:module";

import { seenGroupsDirOf, unallowedSeenGroups } from "../console-core/seen-groups.mjs";
import { accessRisks, accessWarnings, readAccess } from "../console-core/index.mjs";
import { guardKindOf } from "../console-core/engines.mjs";
import {
  ENROLL_TTL_MS, ELEVATION_MS, accessStatus, approvalStore, beginEnrollment, confirmEnrollment, approvalTarget, codeProblem, isEnrolled, readTotpConfig, verifyCode,
} from "../console-core/guard.mjs";
import { messageOf, panelTranslator } from "../console-core/i18n.mjs";
import { HttpError } from "./server-errors.mjs";

// QR-код ссылки otpauth для приложения-аутентификатора — готовым SVG с сервера.
// Кодировщик — web-panel/vendor (MIT); в браузер сторонний скрипт не попадает.
const qrcode = createRequire(import.meta.url)("./vendor/qrcode-generator.cjs");
export function qrSvg(text) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const quiet = 4;
  let path = "";
  for (let row = 0; row < count; row++) for (let col = 0; col < count; col++) {
    if (qr.isDark(row, col)) path += `M${col + quiet} ${row + quiet}h1v1h-1z`;
  }
  const size = count + quiet * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

/** Вид агента для сверки доступа (console-core/guard.mjs) — по таблице движков: у агента
 *  Codex реестра свой список — access.json его каталога. */
export const guardKind = guardKindOf;

/** Сверка с одобренным списком (console-core/guard.mjs) — для показа. */
function guardSummary(env, agentId, engine, { t, store }) {
  const kind = guardKind(engine);
  try {
    const status = accessStatus(kind, agentId, { env, t, store });
    return {
      state: status.state, changes: status.changes ?? [], approvedAt: status.approvedAt ?? null,
      pending: status.pending ? { detectedAt: status.pending.detectedAt, changes: status.pending.changes ?? [] } : null,
      // Что одобрит кнопка «Одобрить» — ровно это и показывается, и отпечаток
      // этого же уходит обратно: сервер одобрит только то, что видел человек.
      approve: ["drift", "unapproved", "tampered", "narrowed"].includes(status.state) || status.pending
        ? (({ source, changes, hash }) => ({ source, changes, hash }))(approvalTarget(kind, agentId, { env, t, store, status }) ?? { source: "none", changes: [], hash: "" })
        : null,
    };
  } catch (error) {
    return { state: "error", changes: [messageOf(error, t)], pending: false, approvedAt: null };
  }
}

/**
 * Доступ агента для страницы. t и store — переводчик и хранилище одобрений (approvalStore), общие
 * для прохода по многим агентам; хранилище живёт не дольше одного ответа.
 */
export function accessSummary(stateDir, env, agentId, engine = "claude", { t = panelTranslator(env), store = approvalStore(env) } = {}) {
  const guard = agentId ? guardSummary(env, agentId, engine, { t, store }) : null;
  try {
    const access = readAccess(stateDir, { engine });
    return {
      ok: true,
      dmPolicy: access.dmPolicy,
      allowFrom: access.allowFrom,
      groups: Object.entries(access.groups).map(([id, g]) => ({
        id, requireMention: g?.requireMention !== false, allowFrom: Array.isArray(g?.allowFrom) ? g.allowFrom.map(String) : [],
      })),
      pendingCount: Object.keys(access.pending ?? {}).length,
      // Группы, где бот есть, но их нет в списке (console-core/seen-groups.mjs): разрешить — та же
      // кнопка добавления группы, под код 2FA.
      seenGroups: unallowedSeenGroups(seenGroupsDirOf(stateDir, engine), access.groups).map(({ id, title, lastSeen }) => ({ id, title, lastSeen })),
      warnings: accessWarnings(access, t, { engine }),
      risks: accessRisks(access, t, { engine }),
      guard,
    };
  } catch (error) {
    return { ok: false, error: t("server.access_unreadable", { error: messageOf(error, t) }), guard };
  }
}

/** state(session) — снимок панели (server-state.mjs): его возвращает подтверждение 2FA. */
export function createGuard({ env, clock, tr }, { state }) {
  function guardInfo(session) {
    const enrolled = isEnrolled(env);
    const until = session?.elevatedUntil ?? 0;
    const owner = enrolled ? String(readTotpConfig(env)?.ownerUserId ?? "") : "";
    // ownerUserId — свой же Telegram id владельца, только оператору панели: им
    // подставляется «кто может писать» новому агенту.
    return { enrolled, ownerSet: Boolean(owner), ownerUserId: owner, elevatedUntil: until > clock() ? until : 0 };
  }

  // --- второй фактор ----------------------------------------------------------
  //
  // Кто может командовать агентом, меняется только в режиме изменения доступа:
  // владелец вводит код из приложения-аутентификатора, и СЕССИЯ ЭТОЙ СТРАНИЦЫ
  // на 5 минут получает право менять списки (как sudo). Украденная cookie без
  // кода, CSRF и любая страница, сумевшая дёрнуть API, список не меняют.
  // Исключение одно — «выключить личку»: аварийная остановка никому не даёт доступа.
  // Агентов Codex это касается так же: их список — access.json (вид codex-registry).
  function requireElevation(session) {
    if (!isEnrolled(env)) {
      throw new HttpError(403, tr("server.2fa_off"), { needs: "enroll" });
    }
    if (!session || !(session.elevatedUntil > clock())) {
      throw new HttpError(403, tr("server.code_needed"), { needs: "code" });
    }
  }

  // Расширить досягаемость агента (widensAgent, widensProject, новый проект или агент,
  // другой бот) — тем же кодом и на те же 5 минут, что список доступа. Без 2FA защищать
  // нечем, и панель работает как раньше.
  const elevateIfEnrolled = (session) => { if (isEnrolled(env)) requireElevation(session); };

  // Дать агенту указания — та же власть, что командовать им: печать в его консоль (в Claude
  // Code строка с «!» выполняет команду оболочки без разрешений), задание таймера, роль. Всё
  // это агент выполнит с полными правами. При включённой 2FA — под кодом, иначе украденная
  // cookie с CSRF, которой список доступа не поменять, командовала бы агентом. Чтобы
  // владельца не спрашивали часто, код открывает указания на 6 часов для этой страницы
  // (просьба владельца: не чаще раза в 6 часов). Смотреть экран, журналы, таймеры и роль,
  // остановить таймер — без кода.
  const INSTRUCTING_MS = 6 * 60 * 60_000;
  function requireInstructing(session, messageKey = "server.instruct_code_needed") {
    if (!isEnrolled(env)) return;
    if (session.elevatedUntil > clock()) session.typingUntil = Math.max(session.typingUntil ?? 0, clock() + INSTRUCTING_MS);
    if (!(session.typingUntil > clock())) throw new HttpError(403, tr(messageKey), { needs: "code" });
  }

  function ownerUserIdOf() {
    return isEnrolled(env) ? String(readTotpConfig(env)?.ownerUserId ?? "") : "";
  }

  const routes = [
    ["POST", /^\/api\/elevate$/, (body, _, session) => {
      const result = verifyCode(env, body.code, clock());
      if (!result.ok) throw new HttpError(result.reason === "locked" ? 429 : 403, codeProblem(result, panelTranslator(env)), { needs: result.reason === "not-enrolled" ? "enroll" : "code" });
      session.elevatedUntil = clock() + ELEVATION_MS;
      return guardInfo(session);
    }],
    ["POST", /^\/api\/elevate\/end$/, (_, __, session) => { session.elevatedUntil = 0; return guardInfo(session); }],

    // Включение 2FA из панели — только ПЕРВОЕ: пока 2FA нет, защищать ещё нечего, и
    // ровно то же без всякого кода делает guard-cli enroll из консоли. Замена секрета
    // (новый телефон) требует текущего кода и остаётся в консоли (enroll --reset).
    // Секрет уходит только этой сессии и только в ответ на этот запрос. Подтверждение
    // кодом сразу открывает сессии режим изменения доступа: новичок тут же вписывает
    // себя в доступ агента, не вводя второй код.
    ["POST", /^\/api\/guard\/enroll$/, (body) => {
      if (isEnrolled(env)) throw new HttpError(409, tr("server.2fa_already_reset"));
      const started = beginEnrollment(env, { ownerUserId: String(body?.ownerUserId ?? "").trim(), account: "owner", now: clock() });
      return { secret: started.secret.replace(/(.{4})/g, "$1 ").trim(), uri: started.uri, qr: qrSvg(started.uri), expiresAt: clock() + ENROLL_TTL_MS };
    }],
    ["POST", /^\/api\/guard\/enroll\/confirm$/, (body, _, session) => {
      if (isEnrolled(env)) throw new HttpError(409, tr("server.2fa_already"));
      confirmEnrollment(env, String(body?.code ?? "").replace(/\s+/g, ""), clock());
      session.elevatedUntil = clock() + ELEVATION_MS;
      return state(session);
    }],
  ];

  return { guardInfo, requireElevation, elevateIfEnrolled, requireInstructing, ownerUserIdOf, routes };
}
