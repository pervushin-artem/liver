// Страница панели: жизнь самой панели — лицензии, перезапуск сервера, обновление, «Остановить».
"use strict";

/** Лицензии панели и программ в её установке — окно с текстами (Настройки → «Обновления»). */
async function openNotices() {
  let notices = [];
  try { ({ notices } = await api("GET", "/api/notices")); } catch (error) { toast(error.message, true); return; }
  const dialog = h("dialog", { class: "log-dialog notices-dialog" });
  const close = () => { if (dialog.open) dialog.close(); dialog.remove(); };
  dialog.append(h("h2", {}, t("settings.notices_title")),
    h("p", { class: "muted" }, t("settings.notices_text")),
    ...notices.map((n) => h("details", {}, h("summary", {}, n.name), h("pre", {}, n.text))),
    h("div", { class: "update-actions" }, h("button", { type: "button", class: "primary", onclick: close }, t("settings.notices_close"))));
  dialog.addEventListener("close", close);
  document.body.append(dialog);
  dialog.showModal();
}

// Перезапуск панели («Включить новую версию», обновление). Сервер выходит, новый поднимает
// web-panel/restart.mjs; сессии прежнего сервера умирают вместе с ним. Страница ждёт новый
// сервер по /api/health (метка boot сменилась) и входит заново: в программе Liver — сама
// (/liver-relogin), в браузере — перечитывается. Новый не ответил за 45 с — ясная ошибка,
// а не тишина на прежней странице без сервера.
const NONCE_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
async function healthAnswer() {
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => NONCE_CHARS[b & 63]).join("");
  const response = await fetch(`/api/health?nonce=${nonce}`, { cache: "no-store", credentials: "omit" });
  return response.ok ? response.json() : null;
}
async function restartPanel() {
  const before = await healthAnswer().catch(() => null);
  await api("POST", "/api/restart");
  toast(t("dash.outdated_restarting"));
  watchRestart(before?.boot ?? null, state?.outdated);
}
// Ожидание нового сервера — не опрос страницы (polls.js), а разовое, до 45 с после нажатия:
// и в скрытом окне оно доводит вход до конца, иначе окно вернулось бы без сервера.
let restartWatch = null;
/** version — новая версия, которую включает перезапуск; перезапускают и без неё. */
function watchRestart(oldBoot, version = null) {
  restartWatch ??= LiverUnfinished.during(globalThis.AgentDash.waitForRestart({
    oldBoot, probe: healthAnswer, sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  }).then((result) => {
    restartWatch = null;
    if (result === "back") {
      // Окно «Обновлено, перезапускаю» своё отработало и страницу не держит.
      for (const done of document.querySelectorAll("dialog.update-dialog[open]")) done.close();
      // В программе — «перезапуск прошёл»: вход заново всегда, без защиты от частых входов.
      if (IN_LIVER_APP) location.assign("/liver-restarted"); else location.reload();
      return;
    }
    showRestartFailed(version);
  }));
}
function showRestartFailed(version) {
  const seconds = Math.round(globalThis.AgentDash.RESTART_WAIT_MS / 1000);
  const dialog = h("dialog", { class: "log-dialog update-dialog", role: "alertdialog" },
    h("h2", {}, version ? t("dash.outdated_title", { version }) : t("dash.restart_failed_title")),
    h("p", { class: "callout danger" }, t(IN_LIVER_APP ? "dash.restart_failed" : "dash.restart_failed_browser", { seconds })),
    h("div", { class: "update-actions" }, h("button", { type: "button", class: "primary", onclick: () => dialog.close() }, t("common.close"))));
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

// --- Обновление панели ----------------------------------------------------------
// Вышло новое — в шапке заметная кнопка с номером последней версии. По ней — что нового и «Обновить»:
// сервер ставит версию (console-core/update.mjs) и перезапускает панель. Включённое в настройках
// автообновление ставит её само — тогда в шапке «Обновлено до X», по ней — что нового.
let update = null;

async function refreshUpdate(force = false) {
  try { update = await api(force ? "POST" : "GET", force ? "/api/update/check" : "/api/update", force ? {} : undefined); }
  catch { return; }
  renderUpdate();
}

/** Версия словами человека: "1.3001.0" → "1.3001" (dash.js, docs/ЭКСПЛУАТАЦИЯ.md). */
const ver = (v) => globalThis.AgentDash.formatVersion(v);
/** Номер версии, а если его не узнать (история цели без меток) — начало sha правки. */
const versionName = (version, target) => (version ? ver(version) : String(target ?? "").slice(0, 7));
/** Последняя версия — та, что предлагается. */
const latestName = () => versionName(update?.latest, update?.target);
/** «Доступна версия …» — одними словами в шапке и в ответе на «Проверить сейчас». */
const availableText = () => t("update.available", { version: latestName() });

function renderUpdate() {
  const el = document.getElementById("update");
  if (!el) return;
  el.replaceChildren();
  // В шапке — только короткая фраза; причина (бывает в несколько строк) — в окне.
  if (update?.installPending) el.append(h("button", { type: "button", class: "update-pending", title: t("update.install_title"), onclick: openPendingDialog }, t("update.install_title")));
  if (update?.problems?.length) el.append(h("button", { type: "button", class: "update-cta", onclick: openProblemsDialog }, t("update.problem")));
  if (update?.autoNotice) el.append(h("button", { type: "button", class: "update-cta done", onclick: openNoticeDialog }, t("update.auto_done", { version: ver(update.autoNotice.to) })));
  if (update?.available) {
    el.append(h("button", { type: "button", class: "update-cta", onclick: openUpdateDialog }, availableText()));
  }
  el.hidden = !el.childElementCount;
}

/** Что нового после автообновления. */
function openNoticeDialog() {
  const n = update.autoNotice;
  noticeDialog([
    h("h2", {}, t("update.auto_title", { version: ver(n.to) })),
    h("p", { class: "muted" }, t("update.auto_from", { from: ver(n.from), to: ver(n.to) })),
    h("h3", {}, t("update.whats_fixed")),
    h("pre", { class: "update-notes" }, n.notes || t("update.no_notes"))]);
}
/** Почему установка не закончена и когда Liver повторит. */
const pendingNote = ({ error }) => (error
  ? [h("p", { class: "callout danger" }, error), h("p", {}, t("update.install_failed"))]
  : [h("p", {}, t("update.install_pending"))]);
/** Есть что поставить — причина в самом окне обновления, над кнопкой «Обновить». */
function openPendingDialog() {
  if (update.available) { openUpdateDialog(); return; }
  const dialog = h("dialog", { class: "log-dialog update-dialog" }, h("h2", {}, t("update.install_title")), pendingNote(update.installPending),
    h("div", { class: "update-actions" }, h("button", { type: "button", class: "primary", onclick: () => dialog.close() }, t("common.close"))));
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}
/** Прошлое обновление оборвалось: что вернулось и где правки человека. */
function openProblemsDialog() {
  noticeDialog([h("h2", {}, t("update.problem")), ...update.problems.map((text) => h("p", {}, text))]);
}

/** Записка об обновлении; «Понятно» убирает все. */
function noticeDialog(body) {
  const dialog = h("dialog", { class: "log-dialog update-dialog" });
  const ok = h("button", { type: "button", class: "primary", onclick: async () => {
    try { await api("POST", "/api/update/notice/dismiss", {}); } catch { /* закроем и так */ }
    update.autoNotice = null; update.problems = []; renderUpdate(); dialog.close();
  } }, t("update.ok"));
  addChildren(dialog, ...body,
    h("div", { class: "update-actions" }, ok));
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

function openUpdateDialog() {
  const dialog = h("dialog", { class: "log-dialog update-dialog" });
  const error = h("p", { class: "callout danger", hidden: true });
  const go = h("button", { type: "button", class: "primary" }, t("update.confirm", { version: latestName() }));
  const cancel = h("button", { type: "button", onclick: () => dialog.close() }, t("update.cancel"));
  go.addEventListener("click", async () => {
    go.disabled = true; cancel.disabled = true; go.textContent = t("update.running"); error.hidden = true;
    try {
      const oldBoot = await healthAnswer().catch(() => null);
      const result = await api("POST", "/api/update", { target: update.target });
      if (result.restarting === false) {
        dialog.replaceChildren(h("h2", {}, t("update.title", { version: ver(result.to) })), h("p", { class: "callout danger" }, t("update.restart_failed", { version: ver(result.to), error: result.restartError ?? "" })));
        return;
      }
      dialog.replaceChildren(h("h2", {}, t("update.title", { version: ver(result.to) })), h("p", {}, t("update.done", { version: ver(result.to) })));
      watchRestart(oldBoot?.boot ?? null, ver(result.to));
    } catch (e) {
      error.textContent = e.message; error.hidden = false;
      go.disabled = false; cancel.disabled = false; go.textContent = t("update.confirm", { version: latestName() });
    }
  });
  addChildren(dialog,
    h("h2", {}, t("update.title", { version: latestName() })),
    h("p", { class: "muted" }, t("update.current", { version: ver(update.current) })),
    update.installPending ? pendingNote(update.installPending) : null,
    h("h3", {}, t("update.whats_new")),
    update.count ? h("p", { class: "muted" }, t("update.count", { count: update.count })) : null,
    h("pre", { class: "update-notes" }, update.notes || t("update.no_notes")),
    update.rewritten ? h("p", { class: "callout" }, t("update.rewritten_note")) : null,
    update.autoFailed ? h("p", { class: "callout danger" }, t("update.auto_failed", { version: versionName(update.autoFailed.version, update.autoFailed.target), error: update.autoFailed.error })) : null,
    h("p", { class: "callout" }, t("update.safe")),
    h("p", { class: "hint" }, t("update.restart_note")),
    error,
    h("div", { class: "update-actions" }, cancel, go));
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

// --- Остановить ------------------------------------------------------------------
// Одна кнопка в шапке на все остановки:
// всех агентов (Liver и служба работают, агенты проснутся на новое сообщение) или всё.
// Новую версию панель включает перезапуском сервера и службы (кнопка в подсказке
// об обновлении), а не остановкой.
function openStopDialog() {
  let mode = "agents";
  const dialog = h("dialog", { class: "log-dialog stop-dialog" });
  const error = h("p", { class: "callout danger", hidden: true });
  const choices = h("div", { class: "choices" });
  const running = Boolean(fleet?.supervisor.running);
  if (!running) mode = "all";
  const paint = () => setChildren(choices,
    choice({ selected: mode === "agents", disabled: !running, title: t("stop.agents"), note: t(running ? "stop.agents_note" : "stop.agents_no_service"), onpick: () => { if (running) { mode = "agents"; paint(); } } }),
    choice({ selected: mode === "all", title: t("stop.all"), note: t("stop.all_note"), onpick: () => { mode = "all"; paint(); } }));
  paint();
  const cancel = h("button", { type: "button", onclick: () => dialog.close() }, t("stop.cancel"));
  const go = h("button", { type: "button", class: "danger-solid" }, t("stop.confirm"));
  go.addEventListener("click", async () => {
    go.disabled = true; cancel.disabled = true; go.textContent = t("stop.running"); error.hidden = true;
    try {
      if (mode === "agents") {
        dialog.close();
        await runAction("stop-all", null, undefined, null);
        return;
      }
      const result = await api("POST", "/api/shutdown", { agents: mode === "all", browser: !IN_LIVER_APP });
      dialog.close();
      showStopped(result);
    } catch (e) {
      error.textContent = e.message; error.hidden = false;
      go.disabled = false; cancel.disabled = false; go.textContent = t("stop.confirm");
    }
  });
  addChildren(dialog, h("h2", {}, t("stop.title")), h("p", { class: "muted" }, t("stop.lead")), choices, error, h("div", { class: "update-actions" }, cancel, go));
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

/**
 * После остановки: сервера больше нет, страница говорит, как запустить снова. Агентов,
 * сервер моделей или консоль остановить не удалось (службы не было, не ответила, кто-то не остановился) — так и сказано,
 * а не «всё остановлено», и программа Liver не закрывается сама: это надо прочитать.
 */
function showStopped({ agents, agentsStopped, steps, launch }) {
  stopped = true;
  const left = agents && (!agentsStopped || (steps ?? []).some(({ ok }) => !ok));
  const problems = (steps ?? []).filter((s) => !s.ok && s.message).map((s) => s.message);
  document.body.replaceChildren(h("div", { class: "welcome" }, h("div", { class: "welcome-card" },
    h("div", { class: "wordmark", "aria-hidden": "true" }, "LIVER", h("i", {}, "_")),
    h("h1", {}, t("stop.done_title")),
    h("p", { class: "lead" }, t(left ? "stop.done_partial" : "stop.done_all")),
    left ? h("p", { class: "callout danger" }, problems.join(" ")) : null,
    launch?.shortcut ? h("p", { class: "hint" }, t("stop.restart_shortcut")) : null,
    launch?.shortcut ? h("code", { class: "stop-path" }, launch.shortcut) : null,
    h("p", { class: "hint" }, t(launch?.browser ? "stop.restart_browser" : launch?.command ? (launch.shortcut ? "stop.restart_command_also" : "stop.restart_command") : launch?.shortcut ? "stop.restart_file_also" : "stop.restart_file")),
    launch?.command || launch?.file ? h("code", { class: "stop-path" }, launch.command ?? launch.file) : null,
    h("p", { class: "hint" }, t("stop.close_tab")))));
  document.title = `${t("stop.done_title")} · ${appName}`;
  // В программе Liver «Всё» закрывает и её саму: агентов больше нет, окну показывать нечего.
  // Переход на /liver-quit перехватывает программа (desktop/main.mjs); в браузере его нет.
  if (agents && !left && IN_LIVER_APP) setTimeout(() => location.assign("/liver-quit"), 1500);
}
