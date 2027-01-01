// Кто может командовать агентом: второй фактор и одобренные списки доступа.
//
// Зачем. Вписать агенту чужой Telegram id — значит отдать постороннему агента с
// ЕГО полными правами на машине. Раньше для этого хватало одной правки
// access.json: из веб-панели, из терминала, самим агентом своими инструментами.
// Теперь:
//
// 1. Любое изменение списка из панели (люди, группы, политика лички, новый
//    агент с допущенными) требует кода из приложения-аутентификатора владельца
//    (TOTP, RFC 6238). Без включённой 2FA список из панели не меняется вовсе;
//    исключение одно — «выключить личку» (аварийная остановка всегда безопасна).
// 2. Последний одобренный список каждого агента хранится здесь, подписанный
//    HMAC ключом этой машины. Лаунчер сверяет с ним текущий файл ПЕРЕД запуском:
//    - совпадает — запуск;
//    - стал УЖЕ (кого-то убрали, личку выключили) — принимается сам: сужение
//      никому не даёт доступа, а откат вернул бы доступ тому, кого убрали;
//    - стал ШИРЕ или другим — файл возвращается к одобренному, изменение
//      откладывается в security\pending, владелец получает сообщение, агент
//      поднимается со СТАРЫМ списком;
//    - одобренного нет, а в файле кто-то есть, или подпись не сходится — агент
//      не поднимается, пока владелец не одобрит.
//    Плагину Telegram лаунчер ставит TELEGRAM_ACCESS_MODE=static: список
//    читается один раз при старте, и правка посреди сессии не действует до
//    следующего запуска — а следующий запуск снова проходит сверку.
//
// ПРЕДЕЛ (честно, подробно — docs/БЕЗОПАСНОСТЬ.md): секрет TOTP и ключ подписи
// лежат на этой же машине. Процесс под той же учётной записью Windows прочитает
// их, как и токены ботов. Защита — от постороннего у веб-панели (кража сессии,
// CSRF), от человека у незаблокированной панели, от агента, который правит
// access.json своими инструментами по чужой просьбе (им это закрыто запретами
// --settings, а в обход — видно и откатывается при запуске). От вредоносной
// программы под вашей учётной записью она не защищает.

import { createHmac } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { engineOf, isEngine } from "./engines.mjs";
import { readJsonOptional, writeFileAtomic } from "./fsutil.mjs";
import { TextError, messageOf as messageOfText, panelTranslator } from "./i18n.mjs";
import { codexChannelsRoot, configPath, secretaryRoot, securityDir } from "./paths.mjs";
import { serviceText } from "./service-text.mjs";
import { apiBaseFromEnv, createTelegramApi } from "./telegram-api.mjs";
import { FILES, canonical, file, logEvent, readKey, renderAll, ru, signature, signatureValid, text, withLock } from "./guard-store.mjs";
import { codeError, guardRemnants, isEnrolled, readTotpConfig, verifyCode } from "./guard-totp.mjs";
import { checkPathId, grantsSomeone, kindOf, readProjection, sourcePath } from "./guard-kinds.mjs";

// Части сторожа — по темам; снаружи по-прежнему зовут guard.mjs.
export { canonical, ensureSecurityDir, logEvent, renderText, restrictToCurrentUser } from "./guard-store.mjs";
export {
  ENROLL_TTL_MS, LOCKOUT_MS, MAX_FAILURES,
  beginEnrollment, codeProblem, confirmEnrollment, guardRemnants, isEnrolled, readTotpConfig, requireOwnerCode, verifyCode,
} from "./guard-totp.mjs";
export { KINDS, readProjection } from "./guard-kinds.mjs";

export const ELEVATION_MS = 5 * 60_000;

/** Что останется после отката. У одиночных полей общей части нет — одобренное. */
function revertPlan(kind, id, approved, { env, dir }) {
  const spec = kindOf(kind);
  const { path, raw, projection } = readProjection(kind, id, { env, dir });
  const target = spec.meet ? spec.meet(approved, projection, raw) : approved;
  // Страховка: ошибка в meet не должна расширить доступ.
  if (!["same", "narrower"].includes(spec.compare(approved, target))) throw new TextError("guard.revert.nothing");
  return {
    target,
    write() {
      writeFileAtomic(path, `${JSON.stringify(spec.apply(spec.read(path), target), null, 2)}\n`);
      // Сужение — в одобренное: иначе следующий откат вернул бы убранных.
      if (canonical(target) !== canonical(approved)) writeApproval(env, kind, id, target, "narrowing");
    },
  };
}

// --- Одобренные списки ------------------------------------------------------------

function approvalKey(kind, id) { return `${kind}:${id}`; }

function readApprovals(env) {
  const data = readJsonOptional(file(env, "approved"));
  return data?.entries && typeof data.entries === "object" ? data.entries : {};
}

/**
 * Хранилище 2FA и одобрений на ОДИН проход: каждый файл (секрет, ключ подписи, одобрения всех
 * агентов) читается один раз, при первом обращении, а не заново у каждого агента. Только чтение и
 * только на время одного синхронного прохода: следующий заводит новое хранилище, поэтому отозванный
 * доступ виден сразу. Не прочитался файл — исключение каждому, кто спросит, а не «одобрений нет».
 * Записи (writeApproval) и проверка кода его не берут: они читают файлы сами, под замком.
 */
export function approvalStore(env = process.env) {
  const once = (read) => {
    let got = null;
    return () => {
      if (!got) { try { got = { value: read(env) }; } catch (error) { got = { error }; } }
      if (got.error) throw got.error;
      return got.value;
    };
  };
  return { enrolled: once(isEnrolled), remnants: once(guardRemnants), entries: once(readApprovals), key: once(readKey) };
}

export function getApproval(env, kind, id, store = approvalStore(env)) {
  const entry = store.entries()[approvalKey(kind, id)];
  if (!entry) return null;
  const key = store.key();
  const { sig, ...body } = entry;
  // Подпись связывает список с видом и id агента: чужое одобрение под своё имя не переносится.
  const valid = Boolean(key) && body.kind === kind && body.id === id && signatureValid(key, body, sig);
  return { ...body, valid };
}

export function writeApproval(env, kind, id, projection, how, now = Date.now()) {
  return withLock(env, () => {
    const key = readKey(env);
    if (!key) throw new TextError("guard.error.not_enrolled_approve");
    const entries = readApprovals(env);
    const body = { kind, id, projection, approvedAt: new Date(now).toISOString(), how };
    entries[approvalKey(kind, id)] = { ...body, sig: signature(key, body) };
    writeFileAtomic(file(env, "approved"), `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
    logEvent(env, { type: "approved", kind, id, how });
    return body;
  });
}

// --- Уровень доступа агента к компьютеру --------------------------------------------
//
// «project» — только свой проект (по умолчанию). «computer» — весь компьютер: чужие проекты,
// папки и роли других агентов (просьба владельца 02.12.2026: «я даю задачу — агент должен
// мочь её выполнить»). Закрытым остаётся и при «computer» каталог панели (2FA, ключ подписи,
// реестр) и токены ботов со списками доступа: иначе агент выдал бы себе что угодно.
//
// Хранится одобрением с подписью, как списки доступа: «computer» в файле без подписи — это
// «project». Расширить — только кодом владельца; сузить можно без кода.
export const REACH_LEVELS = ["project", "computer"];

export function readReach(id, env = process.env) {
  const entry = getApproval(env, "reach", id);
  return entry?.valid && entry.projection?.level === "computer" ? "computer" : "project";
}

export function setReach(ids, level, code, { env = process.env, now = Date.now() } = {}) {
  if (!REACH_LEVELS.includes(level)) throw new TextError("guard.reach.bad_level", { level });
  if (!ids.length) throw new TextError("guard.change.nothing");
  if (level === "computer") {
    const check = verifyCode(env, code, now);
    if (!check.ok) throw codeError(check);
  }
  return ids.map((id) => writeApproval(env, "reach", id, { level }, level === "computer" ? "code" : "narrow", now));
}

/** Агента убрали: его уровень уходит с ним. Новый агент с тем же id начинает со своего
 *  проекта. Сужение — ключ и код не нужны. Возвращает, было ли что убирать. */
export function forgetReach(id, env = process.env) {
  if (!existsSync(file(env, "approved"))) return false;
  return withLock(env, () => {
    const entries = readApprovals(env);
    const key = approvalKey("reach", id);
    if (!(key in entries)) return false;
    delete entries[key];
    writeFileAtomic(file(env, "approved"), `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
    logEvent(env, { type: "reach-forgotten", id });
    return true;
  });
}

// Имя отложенного — из id и при каталоге в аргументах (там id сам путь не строит): «..» и
// разделители вывели бы запись и удаление за пределы security\pending.
function pendingPath(env, kind, id) {
  checkPathId(id, true);
  return join(securityDir(env), FILES.pending, `${kind}-${id}.json`);
}

export function readPending(env, kind, id) {
  try { return readJsonOptional(pendingPath(env, kind, id)); } catch { return null; }
}

/** Чем текущий список отличается от одобренного — данными { key, params }. */
export function describeChangeItems(kind, approved, current) {
  const lines = [];
  if (kind === "claude") {
    const a = approved ?? { dmPolicy: "—", allowFrom: [], groups: {}, mentionPatterns: [] };
    if (a.dmPolicy !== current.dmPolicy) lines.push(text("guard.change.dm_policy", { from: a.dmPolicy, to: current.dmPolicy }));
    const added = current.allowFrom.filter((x) => !a.allowFrom.includes(x));
    const removed = a.allowFrom.filter((x) => !current.allowFrom.includes(x));
    if (added.length) lines.push(text("guard.change.dm_added", { ids: added.join(", ") }));
    if (removed.length) lines.push(text("guard.change.dm_removed", { ids: removed.join(", ") }));
    for (const id of Object.keys(current.groups)) {
      if (!a.groups[id]) {
        const users = current.groups[id].allowFrom.join(", ");
        lines.push(text("guard.change.group_new", { group: id, users: users || text("guard.change.group_anyone") }));
      } else if (canonical(a.groups[id]) !== canonical(current.groups[id])) lines.push(text("guard.change.group_changed", { group: id }));
    }
    for (const id of Object.keys(a.groups)) if (!current.groups[id]) lines.push(text("guard.change.group_removed", { group: id }));
    if (canonical(a.mentionPatterns) !== canonical(current.mentionPatterns)) lines.push(text("guard.change.mention_patterns"));
  } else {
    // Поля бывают строками, списками и объектами: сравнивать по канону, а не по
    // ссылке, и печатать читаемо, а не «[object Object]».
    const blank = (v) => v == null || v === "" || (typeof v === "object" && !Object.keys(v).length);
    const show = (v) => (blank(v) ? "" : typeof v === "string" ? v : canonical(v));
    for (const field of Object.keys(current)) {
      const before = approved?.[field];
      if (blank(before) && blank(current[field])) continue;
      if (canonical(before ?? "") !== canonical(current[field])) lines.push(text("guard.change.field", { field, before: show(before), after: show(current[field]) }));
    }
  }
  return lines;
}

const nonstandard = (problems) => problems.map((problem) => text("guard.change.nonstandard", { problem }));

/**
 * Отложенное изменение — разницей с НЫНЕШНИМ одобрением, на языке t. Сохранённое описание
 * устаревает: владелец убрал человека, а под «добавлен 9» одобрялось и его возвращение.
 * Замечания о виде файла относятся к самому изменению и берутся сохранённые.
 */
function describePending(kind, pending, approved, t) {
  if (!pending?.projection || typeof pending.projection !== "object") return pending;
  const shape = (Array.isArray(pending.changeItems) ? pending.changeItems : []).filter((item) => item?.key === "guard.change.nonstandard");
  const changeItems = [...shape, ...describeChangeItems(kind, approved, pending.projection)];
  return { ...pending, changeItems, changes: renderAll(changeItems, t) };
}

/**
 * Состояние доступа агента — только чтение. state:
 *   off         2FA не включена, ничего не сверяется;
 *   approved    совпадает с одобренным;
 *   narrowed    стал уже одобренного (при запуске примется сам);
 *   drift       стал шире / другим (при запуске откатится к одобренному);
 *   unapproved  одобренного нет, а доступ у кого-то есть (запуск не состоится);
 *   empty       одобренного нет, но и доступа ни у кого (примется сам);
 *   tampered    подпись одобрения не сходится (запуск не состоится);
 *   error       файл не читается.
 * store — хранилище прохода по многим агентам (approvalStore).
 */
export function accessStatus(kind, id, { env = process.env, dir = "", t = ru(), store = approvalStore(env) } = {}) {
  const spec = kindOf(kind);
  const base = { kind, id, enrolled: store.enrolled() };
  let current;
  try { current = readProjection(kind, id, { env, dir }); }
  catch (error) { return { ...base, state: "error", error: t("guard.status.unreadable", { error: messageOfText(error, t) }) }; }
  const pending = readPending(env, kind, id);
  const result = { ...base, source: current.path, current: current.projection, pending: describePending(kind, pending, null, t) };
  if (!base.enrolled) {
    // Следы включённой 2FA без самой 2FA: удалили секрет или ключ. Это не
    // «выключено», а «выключили в обход» — агент не поднимается, панель краснеет.
    if (store.remnants()) return { ...result, state: "tampered", error: t("guard.status.files_deleted") };
    return { ...result, state: "off" };
  }
  let approval;
  try { approval = getApproval(env, kind, id, store); }
  catch (error) { return { ...result, state: "tampered", error: messageOfText(error, t) }; }
  const shape = kindOf(kind).problems ? kindOf(kind).problems(current.raw) : [];
  if (!approval) {
    const changeItems = [...nonstandard(shape), ...describeChangeItems(kind, null, current.projection)];
    return { ...result, state: shape.length || grantsSomeone(kind, current.projection) ? "unapproved" : "empty", changes: renderAll(changeItems, t), changeItems };
  }
  if (!approval.valid) return { ...result, state: "tampered", approved: approval.projection };
  result.pending = describePending(kind, pending, approval.projection, t);
  const problems = spec.problems ? spec.problems(current.raw) : [];
  const relation = problems.length ? "wider" : spec.compare(approval.projection, current.projection);
  const state = relation === "same" ? "approved" : relation === "narrower" ? "narrowed" : "drift";
  const changeItems = [...nonstandard(problems), ...describeChangeItems(kind, approval.projection, current.projection)];
  return { ...result, state, approved: approval.projection, approvedAt: approval.approvedAt, changes: renderAll(changeItems, t), changeItems };
}

// --- Сообщение владельцу ---------------------------------------------------------
//
// Через бота ЭТОГО же агента и только владельцу из настроек 2FA, причём лишь если
// владелец есть в ОДОБРЕННОМ списке агента (значит, он писал этому боту, и бот
// может ему ответить). Адресата нельзя брать из изменённого файла: тогда
// предупреждение получил бы как раз тот, кого вписали. Пишет панель, а не агент, — текст
// с пометкой «⚙️ Панель:» на языке панели (console-core/service-text.mjs).

export async function alertOwner(env, kind, id, message, { token = "", dir = "", fetchImpl = globalThis.fetch, t = ru() } = {}) {
  const owner = String(readTotpConfig(env)?.ownerUserId ?? "");
  if (!owner) return { sent: false, reason: t("guard.alert.no_owner") };
  const approval = getApproval(env, kind, id);
  if (!approval?.valid || !kindOf(kind).ownerReachable(approval.projection, owner)) {
    return { sent: false, reason: t("guard.alert.owner_not_approved") };
  }
  const botToken = token || kindOf(kind).tokenFrom(sourcePath(kind, id, env, dir), env);
  if (!botToken) return { sent: false, reason: t("guard.alert.no_token") };
  try {
    // Подмена адреса — только в тестах и на петле: иначе отказ (уходит в причину ниже).
    const tg = createTelegramApi(botToken, { base: apiBaseFromEnv(env), fetchImpl });
    const response = await tg.request("sendMessage", { chat_id: owner, text: serviceText(message, panelTranslator(env)) }, { timeoutMs: 10_000 });
    return response.ok ? { sent: true } : { sent: false, reason: t("guard.alert.http", { status: response.status }) };
  } catch (error) {
    // Текст ошибки fetch может содержать адрес с токеном — наружу только класс.
    return { sent: false, reason: t("guard.alert.network", { error: error.name }) };
  }
}

// --- Решение лаунчера ----------------------------------------------------------

/**
 * Что делать лаунчеру. Возвращает { start, enforced, state, message, alert }.
 * enforced — 2FA включена: лаунчер ставит плагину статичный список.
 * dryRun — только решить, ничего не писать и не отправлять.
 */
export async function enforceAtLaunch(kind, id, { env = process.env, dir = "", token = "", dryRun = false, fetchImpl } = {}) {
  // Решение читает лаунчер (консоль) — по-русски; сообщение владельцу в Telegram —
  // на языке панели этой машины.
  const t = ru();
  const owner = panelTranslator(env);
  const status = accessStatus(kind, id, { env, dir, t });
  const spec = kindOf(kind);
  const agent = (tr) => `${tr(spec.labelKey)} ${id}`;
  const ownerChanges = () => renderAll(status.changeItems ?? [], owner).join("\n");
  const decision = { kind, id, state: status.state, enforced: status.enrolled, changes: status.changes ?? [] };
  const cli = "node console-core/guard-cli.mjs";
  const ref = `${kind}:${id}`;
  // Ровно сверенный список — строкой: PowerShell 5.1, разбирая и собирая JSON заново,
  // портит списки из одного элемента. Дальше — approved-access.mjs.
  const allow = (projection, rest) => ({ ...decision, start: true, snapshot: JSON.stringify(projection), ...rest });
  switch (status.state) {
    case "off":
      return { ...decision, start: true, message: t("guard.launch.off") };
    case "approved":
      return allow(status.current, { message: t("guard.launch.approved") });
    case "empty":
      if (!dryRun) writeApproval(env, kind, id, status.current, "empty");
      return allow(status.current, { message: t("guard.launch.empty") });
    case "narrowed": {
      if (dryRun) return allow(status.current, { message: t("guard.launch.narrowed_dry") });
      {
        const path = sourcePath(kind, id, env, dir);
        writeFileAtomic(path, `${JSON.stringify(spec.apply(spec.read(path), status.current), null, 2)}\n`);
      }
      writeApproval(env, kind, id, status.current, "narrowing");
      const alert = await alertOwner(env, kind, id,
        owner("guard.alert.narrowed", { agent: agent(owner), changes: ownerChanges() }), { token, dir, fetchImpl, t });
      return allow(status.current, { alert, message: t("guard.launch.narrowed") });
    }
    case "drift": {
      let plan;
      try {
        plan = revertPlan(kind, id, status.approved, { env, dir });
      } catch (error) {
        return { ...decision, start: false, message: t("guard.launch.revert_failed", { error: messageOfText(error, t) }) };
      }
      if (dryRun) return allow(plan.target, { message: t("guard.launch.drift_dry") });
      // Сначала отложить и предупредить, потом откатить: откат — запись в файл, и
      // если она не удастся, агент не поднимется (ниже), а изменение не потеряется.
      // changes — по-русски для консоли и старых версий; changeItems — для перевода.
      withLock(env, () => writeFileAtomic(pendingPath(env, kind, id), `${JSON.stringify({
        kind, id, projection: status.current, approved: status.approved, changes: status.changes, changeItems: status.changeItems, detectedAt: new Date().toISOString(),
      }, null, 2)}\n`));
      logEvent(env, { type: "drift-reverted", kind, id, changes: status.changes });
      const alert = await alertOwner(env, kind, id,
        owner("guard.alert.drift", { agent: agent(owner), changes: ownerChanges(), cli, ref }),
        { token, dir, fetchImpl, t });
      // Всё, что вместе с расширением убрали (людей, группы, личку целиком), остаётся
      // убранным: revertPlan оставляет только общее.
      try {
        plan.write();
      } catch (error) {
        return { ...decision, start: false, alert, message: t("guard.launch.revert_failed", { error: messageOfText(error, t) }) };
      }
      return allow(plan.target, { alert, message: t("guard.launch.drift") });
    }
    case "unapproved":
      if (!dryRun) {
        withLock(env, () => writeFileAtomic(pendingPath(env, kind, id), `${JSON.stringify({
          kind, id, projection: status.current, approved: null, changes: status.changes, changeItems: status.changeItems, detectedAt: new Date().toISOString(),
        }, null, 2)}\n`));
        logEvent(env, { type: "unapproved-blocked", kind, id });
      }
      return { ...decision, start: false, message: t("guard.launch.unapproved", { cli, ref }) };
    case "tampered":
      if (!dryRun) logEvent(env, { type: "tampered-blocked", kind, id });
      return { ...decision, start: false, message: status.error ? t("guard.launch.tampered_error", { error: status.error }) : t("guard.launch.tampered", { cli, ref }) };
    default:
      return { ...decision, start: false, message: status.error ?? t("guard.launch.unreadable") };
  }
}

// --- Действия владельца ---------------------------------------------------------

/** Одобрить отложенное изменение (или текущий файл, если отложенного нет). Нужен код и
 *  expect — отпечаток того, что человеку ПОКАЗАЛИ до ввода кода (approvalTarget). */
export function approveAccess(kind, id, code, { env = process.env, dir = "", now = Date.now(), expect } = {}) {
  if (!expect) throw new TextError("guard.approve.stale");
  const check = verifyCode(env, code, now);
  if (!check.ok) throw codeError(check);
  return approveAccessVerified(kind, id, { env, dir, now, expect });
}

/** То же без проверки кода — для веб-панели, где код уже проверен входом в
 *  режим изменения доступа (elevation). Вызывать только после проверки кода. Без
 *  отпечатка показанного не одобряется ничего. */
export function approveAccessVerified(kind, id, { env = process.env, dir = "", now = Date.now(), expect } = {}) {
  if (!isEnrolled(env)) throw new TextError("guard.approve.not_enrolled");
  const spec = kindOf(kind);
  const target = approvalTarget(kind, id, { env, dir });
  if (!target) throw new TextError("guard.approve.nothing");
  if (!expect || expect !== target.hash) throw new TextError("guard.approve.stale");
  const path = sourcePath(kind, id, env, dir);
  const projection = target.projection;
  // Файл всегда переписывается в канонический вид: плагин должен читать ровно
  // то, что одобрено (строка вместо списка и т. п. — см. claudeShapeProblems).
  writeFileAtomic(path, `${JSON.stringify(spec.apply(spec.read(path), projection), null, 2)}\n`);
  const body = writeApproval(env, kind, id, projection, "totp", now);
  rmSync(pendingPath(env, kind, id), { force: true });
  return body;
}

/** Отказаться от отложенного изменения и вернуть файл к одобренному. Код не нужен: это сужение. */
export function revertAccess(kind, id, { env = process.env, dir = "" } = {}) {
  const approval = getApproval(env, kind, id);
  if (!approval?.valid) throw new TextError("guard.revert.no_approval");
  const status = accessStatus(kind, id, { env, dir });
  const pending = Boolean(status.pending);
  // Без кода — только сужение. Файл переписывается (revertPlan) лишь тогда,
  // когда он ШИРЕ одобренного: «вернуть одобренный» поверх сужения (владелец
  // убрал человека в терминале) вернуло бы убранного без кода. Найдено ревью.
  if (status.state !== "drift" && !pending) throw new TextError("guard.revert.nothing");
  let result = approval.projection;
  if (status.state === "drift") {
    const plan = revertPlan(kind, id, approval.projection, { env, dir });
    plan.write();
    result = plan.target;
  }
  rmSync(pendingPath(env, kind, id), { force: true });
  logEvent(env, { type: "reverted", kind, id, rewrote: status.state === "drift" });
  return result;
}

/** Что именно одобрит approve: отложенное, а если его нет — текущий файл.
 *  hash — отпечаток агента, нынешнего одобрения и нового списка: показывающий шлёт тот,
 *  что ПОКАЗАЛ, и одобряется только он. Сменилось одобрение — другая и разница, поэтому
 *  прежний отпечаток не годится. store — хранилище прохода (approvalStore), status — уже
 *  посчитанный по нему accessStatus: показывающему нужны оба, и второе чтение ни к чему. */
export function approvalTarget(kind, id, { env = process.env, dir = "", t = ru(), store = approvalStore(env), status = accessStatus(kind, id, { env, dir, t, store }) } = {}) {
  // Отпечаток — по проекции, а не по тексту changes: язык показа на него не влияет.
  let stamp;
  try { stamp = approvalStamp(env, kind, id, store); } catch (error) { stamp = `unreadable: ${error.message}`; }
  const target = (source, projection, changes) => ({ source, projection, changes: changes ?? [], hash: projectionHash({ kind, id, stamp, projection }) });
  if (status.pending?.projection) return target("pending", status.pending.projection, status.pending.changes);
  return status.current ? target("current", status.current, status.changes) : null;
}

export function projectionHash(projection) {
  return createHmac("sha256", "agent-console-projection").update(canonical(projection)).digest("hex").slice(0, 24);
}

/**
 * Все агенты, у которых есть поверхность доступа: реестр + Codex + секретари. rowKind — вид, по
 * которому агент стоит строкой в панели: у профилей чатов (claude-chats) — вид общего списка его
 * движка (claude у агента Claude, codex-registry у агента под мостом Codex), у остальных — свой.
 */
export function listGuardedAgents(env = process.env) {
  const agents = [];
  const registry = readJsonOptional(configPath(env));
  // Агент Codex реестра — вид codex-registry (его список — access.json); папка
  // с прежним agent.json у перенесённого агента остаётся, но её список больше
  // никто не исполняет, и сверять его значило бы требовать одобрения мёртвого.
  const registeredCodex = new Set();
  for (const agent of Array.isArray(registry?.agents) ? registry.agents : []) {
    if (!agent?.id) continue;
    // Виды сверки — по таблице движков: общий список и полномочия чатов, если движок их знает.
    // Агента незнакомого движка не поднимет ни один лаунчер — сверять у него нечего.
    if (!isEngine(agent.engine)) continue;
    const caps = engineOf(agent.engine);
    for (const kind of [caps.guardKind, caps.chatsGuardKind].filter(Boolean)) agents.push({ kind, id: String(agent.id), rowKind: caps.guardKind });
    if (caps.guardKind === "codex-registry") registeredCodex.add(String(agent.id));
  }
  for (const [kind, root, name] of [["codex", codexChannelsRoot(env), "agent.json"], ["secretary", secretaryRoot(env), "secretary.json"]]) {
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (kind === "codex" && registeredCodex.has(entry.name)) continue;
      if (entry.isDirectory() && existsSync(join(root, entry.name, name))) agents.push({ kind, id: entry.name, rowKind: kind });
    }
  }
  return agents;
}

/**
 * Разовая миграция: текущие списки всех агентов — одобренные. Повтор ничего не
 * меняет (одобренное и так совпадает). dryRun — показать, ничего не писать и кода не требовать.
 * expect — показанный план: набор агентов или любой список с тех пор изменился — отказ.
 */
export function snapshotAll({ env = process.env, code = "", dryRun = false, now = Date.now(), expect = null, t = ru() } = {}) {
  const store = approvalStore(env);
  const plan = listGuardedAgents(env).map(({ kind, id }) => {
    try {
      const { projection } = readProjection(kind, id, { env });
      const approval = store.enrolled() ? getApproval(env, kind, id, store) : null;
      const same = approval?.valid && canonical(approval.projection) === canonical(projection);
      return { kind, id, projection, action: same ? "unchanged" : "approve" };
    } catch (error) {
      return { kind, id, action: "error", error: messageOfText(error, t) };
    }
  });
  if (dryRun) return plan;
  if (!isEnrolled(env)) throw new TextError("guard.snapshot.enroll_first");
  if (expect && canonical(expect) !== canonical(plan)) throw new TextError("guard.approve.stale");
  if (plan.some((p) => p.action === "approve")) {
    const check = verifyCode(env, code, now);
    if (!check.ok) throw codeError(check);
    for (const item of plan) {
      if (item.action !== "approve") continue;
      writeApproval(env, item.kind, item.id, item.projection, "migration", now);
      rmSync(pendingPath(env, item.kind, item.id), { force: true });
    }
  }
  return plan;
}

/** Вид агента и id из «kind:id» или голого id (ищется по всем видам). */
export function resolveAgentRef(ref, env = process.env) {
  const text = String(ref ?? "").trim();
  const match = /^(claude-chats|claude|codex-registry|codex|secretary):(.+)$/.exec(text);
  if (match) return { kind: match[1], id: match[2] };
  const found = listGuardedAgents(env).filter((a) => a.id === text);
  if (found.length === 1) return found[0];
  if (found.length > 1) throw new TextError("guard.ref.ambiguous", { id: text, options: found.map((f) => `${f.kind}:${f.id}`).join(", ") });
  throw new TextError("guard.ref.unknown", { id: text });
}

/** Аварийная остановка: личка выключена, списки — общая часть одобренного и файла (как
 *  при откате, meetClaude). Код не нужен: никому доступ это не даёт. Одобренное целиком
 *  вернуло бы группы и людей, которых убрали после одобрения (сужение принимается само). */
export function disableAccess(kind, id, { env = process.env } = {}) {
  if (kind !== "claude" && kind !== "codex-registry") throw new TextError("guard.disable.kind");
  const spec = kindOf(kind);
  const path = sourcePath(kind, id, env, "");
  const approval = isEnrolled(env) ? getApproval(env, kind, id) : null;
  const raw = spec.read(path);
  const current = spec.project(raw);
  // Одобренного нет (2FA выключена, агент новый) — списки остаются как есть,
  // меняется только политика: остановка не должна стирать, кому агент отвечал.
  // Одобренным такой список не становится: люди в нём не проверены.
  const base = approval?.valid ? spec.meet(approval.projection, current, raw) : current;
  const target = { ...base, dmPolicy: "disabled" };
  // Страховка: ошибка в meet не должна расширить одобренное.
  if (approval?.valid && !["same", "narrower"].includes(spec.compare(approval.projection, target))) throw new TextError("guard.revert.nothing");
  writeFileAtomic(path, `${JSON.stringify(spec.apply(raw, target), null, 2)}\n`);
  if (approval?.valid) {
    writeApproval(env, kind, id, target, "kill-switch");
    rmSync(pendingPath(env, kind, id), { force: true });
  }
  return target;
}

/** Отпечаток действующего одобрения: сменилось одобрение — сменился и он. */
function approvalStamp(env, kind, id, store = approvalStore(env)) {
  const approval = getApproval(env, kind, id, store);
  return canonical(approval ? [approval.valid, approval.approvedAt ?? "", approval.projection] : null);
}

/**
 * Точный результат изменения — до кода и до записи. Основа — файл, прочитанный ОДИН раз и
 * сверенный с подписанным списком: он равен одобренному или уже него. Иначе — отказ: правка
 * «поверх» неодобренного изменения одобрила бы и его. Отложенное изменение сюда не входит.
 */
function planAccessChange(kind, id, transform, { env, dir = "" }) {
  if (!isEnrolled(env)) throw new TextError("guard.change.not_enrolled");
  const spec = kindOf(kind);
  const path = sourcePath(kind, id, env, dir);
  const stamp = approvalStamp(env, kind, id);
  const approval = getApproval(env, kind, id);
  const raw = spec.read(path);
  const base = spec.project(raw);
  const relation = approval?.valid ? spec.compare(approval.projection, base) : "";
  const clean = !(spec.problems?.(raw).length)
    && (approval ? ["same", "narrower"].includes(relation) : !grantsSomeone(kind, base));
  if (!clean) throw new TextError("guard.change.bypassed");
  const next = transform(spec.apply(raw, base));
  return { kind, id, path, stamp, base: canonical(raw), next, projection: spec.project(next) };
}

/** Записать и подписать ровно план; с тех пор что-то изменилось — отказ, и ничего не записано. */
function assertFresh(plan, env) {
  if (approvalStamp(env, plan.kind, plan.id) !== plan.stamp || canonical(kindOf(plan.kind).read(plan.path)) !== plan.base) {
    throw new TextError("guard.approve.stale");
  }
}

function commitAccessChange(plan, how, { env, now = Date.now() }) {
  const { kind, id, path } = plan;
  assertFresh(plan, env);
  writeFileAtomic(path, `${JSON.stringify(plan.next, null, 2)}\n`);
  // Подписан посчитанный список, а не перечитанный файл: правка, попавшая между
  // записью и подписью, останется неодобренной, и запуск её откатит.
  writeApproval(env, kind, id, plan.projection, how, now);
  return plan.projection;
}

/**
 * Изменение из панели: код уже проверен входом в режим изменения доступа.
 * transform получает список и возвращает новый. Возвращает новую проекцию. dir — каталог
 * нового агента: в реестре его ещё нет, и место по id не узнать.
 */
export function changeAccessApproved(kind, id, transform, { env = process.env, how = "panel", dir = "" } = {}) {
  return commitAccessChange(planAccessChange(kind, id, transform, { env, dir }), how, { env });
}

/**
 * То же одной командой с кодом (guard-cli grant). Код проверяется ДО записи: неверный,
 * повторный или заблокированный не меняет ни списка, ни одобрения, ни отложенного.
 * Раньше список менялся первым, а при неверном коде «откатывался» — и часть изменений
 * оставалась; верный код одобрял и чужую правку файла (30.11.2026).
 */
export function changeAccessWithCode(kind, id, code, transform, { env = process.env, now = Date.now() } = {}) {
  return changeManyWithCode([{ kind, id, transform }], code, { env, now })[0];
}

/**
 * Несколько изменений, у одного или разных агентов, одним кодом. Планы — до кода; не
 * сложился хоть один, неверный код или список успел измениться — не пишется ничего.
 * Возвращает новые проекции в том же порядке.
 */
export function changeManyWithCode(changes, code, { env = process.env, now = Date.now() } = {}) {
  if (!changes.length) throw new TextError("guard.change.nothing");
  const plans = changes.map(({ kind, id, transform }) => planAccessChange(kind, id, transform, { env }));
  const check = verifyCode(env, code, now);
  if (!check.ok) throw codeError(check);
  for (const plan of plans) assertFresh(plan, env);
  return plans.map((plan) => commitAccessChange(plan, "grant", { env, now }));
}

/**
 * Перенос агента Codex в реестр (install\import-codex-agents.mjs): одобренный
 * список прежней схемы — {allowedUserId} в agent.json — переносится на новый
 * access.json, если новый допускает РОВНО того же человека и только в личку. Это
 * не расширение доступа, а тот же человек в другом файле, поэтому кода не нужно.
 * Иначе (одобренного нет, подпись не сходится, люди разные) — ничего не пишется:
 * агент встанет «не одобрен», и владелец одобрит сам. Возвращает, что сделано.
 */
export function carryCodexApproval(id, { env = process.env, now = Date.now() } = {}) {
  if (!isEnrolled(env)) return { carried: false, reason: ru()("guard.carry.not_enrolled") };
  const legacy = getApproval(env, "codex", id);
  if (!legacy?.valid) return { carried: false, reason: ru()("guard.carry.no_legacy") };
  const current = readProjection("codex-registry", id, { env }).projection;
  const only = String(legacy.projection.allowedUserId ?? "");
  const same = only && current.dmPolicy !== "pairing" && current.allowFrom.length === 1 && current.allowFrom[0] === only
    && Object.keys(current.groups).length === 0;
  if (!same) return { carried: false, reason: ru()("guard.carry.mismatch") };
  writeApproval(env, "codex-registry", id, current, "migration", now);
  return { carried: true, reason: ru()("guard.carry.done") };
}
