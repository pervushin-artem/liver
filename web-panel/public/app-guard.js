// Страница панели: защита кодом с телефона (2FA). Действие под кодом (withCode, askCode),
// включение защиты: кнопка, плашка обзора, окно и блок с QR (тот же в «Первых шагах»).
"use strict";

// Изменение доступа требует кода из приложения-аутентификатора: сервер отвечает
// needs: "code", страница спрашивает код и входит в режим изменения доступа на
// 5 минут (POST /api/elevate), потом повторяет действие. Код проверяет сервер.
async function withCode(action, promptKey = "guard.code_prompt") {
  try { return await action(); }
  catch (error) {
    if (error.needs !== "code") throw error;
    const code = await askCode(t(promptKey));
    if (!code) throw new Error(t("guard.code_missing"));
    await api("POST", "/api/elevate", { code: code.trim() });
    return action();
  }
}

// Код спрашивает своё окно, а не window.prompt: программа Liver (Electron) prompt не
// поддерживает — он молча возвращал пустоту, и ни одно действие под кодом в программе не
// выполнялось (найдено 04.12.2026). null — отказались.
function askCode(text) {
  return new Promise((resolve) => {
    const dialog = h("dialog", { class: "log-dialog code-dialog" });
    const input = h("input", { type: "text", inputmode: "numeric", autocomplete: "one-time-code", maxlength: "10", spellcheck: "false", "aria-label": t("guard.code_label") });
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(value);
    };
    dialog.append(h("form", { onsubmit: (e) => { e.preventDefault(); finish(input.value.replace(/\s+/g, "") || null); } },
      h("h2", {}, t("guard.code_title")),
      h("p", { class: "muted" }, text),
      input,
      h("div", { class: "update-actions" },
        h("button", { type: "button", onclick: () => finish(null) }, t("stop.cancel")),
        h("button", { type: "submit", class: "primary" }, t("guard.code_ok")))));
    dialog.addEventListener("close", () => finish(null));   // Esc
    document.body.append(dialog);
    dialog.showModal();
    input.focus();
  });
}

// --- Защита кодом с телефона (2FA) ---------------------------------------------------------
// Включить её можно с обзора (плашка) и со страницы агента (карточка доступа): одна кнопка
// открывает то же окно, что шаг «Первых шагов» (enrollBlock). Команда консоли — для разработчика.

/** Кнопка «Включить защиту». */
function enrollButton() {
  return h("button", { type: "button", class: "btn primary", "data-act": "enroll", onclick: openEnrollDialog }, t("dash.no_2fa_button"));
}

/** Команда консоли того же действия — под «Для разработчика». */
function guardCliDetails() {
  const command = "node console-core/guard-cli.mjs enroll";
  return h("details", { class: "tech" }, h("summary", {}, t("common.for_developers")),
    h("p", { class: "hint" }, t("dash.no_2fa_cli")), h("p", {}, h("code", { class: "mono" }, command), " ", copyButton(command)));
}

/**
 * Плашка обзора строится один раз на язык: опрос каждые 4 с иначе пересоздавал бы её, и
 * раскрытое «Для разработчика» захлопывалось бы само.
 */
const noteCache = new Map();
function cachedNote(id, build) {
  const key = `${i18n?.lang}:${id}`;
  if (!noteCache.has(key)) noteCache.set(key, build());
  return noteCache.get(key);
}

function guardBanner() {
  return h("div", { class: "callout danger banner", "data-note": "no-2fa" },
    h("div", { class: "banner-text" }, h("strong", {}, t("dash.no_2fa_title")), h("span", {}, t("dash.no_2fa_text")), guardCliDetails()),
    enrollButton());
}

/** Окно включения 2FA: тот же QR и код, что в «Первых шагах». Включилась — окно закрывается. */
function openEnrollDialog() {
  const dialog = h("dialog", { class: "log-dialog enroll-dialog", "aria-labelledby": "enroll-title" });
  const draw = () => {
    if (state.guard?.enrolled) { dialog.close(); return; }
    dialog.replaceChildren(
      h("div", { class: "log-head" }, h("h2", { id: "enroll-title" }, t("onboard.guard.title")),
        h("button", { class: "small", type: "button", onclick: () => dialog.close() }, t("common.close"))),
      h("p", { class: "muted" }, t("onboard.guard.text")),
      enrollBlock(draw, draw));
  };
  // Защита включилась — плашки обзора и карточки доступа больше не нужны: страница заново.
  dialog.addEventListener("close", () => { dialog.remove(); if (state.guard?.enrolled) render(); });
  document.body.append(dialog);
  draw();
  dialog.showModal();
}

let enrollment = null; // { qr, secret, expiresAt } — пока владелец сканирует QR
/** Начатое включение; срок секрета на сервере вышел — его больше нет, и QR нужен новый. */
function enrolling() {
  if (enrollment && Date.now() >= enrollment.expiresAt) enrollment = null;
  return enrollment;
}
// Новый QR — новый секрет: код из телефона, где отсканирован прежний, не подошёл бы.
LiverUnfinished.page("enroll", () => Boolean(enrolling()));

function enrollBlock(redraw, onDone = null) {
  if (!enrolling()) {
    const owner = h("input", { inputmode: "numeric", placeholder: t("onboard.guard.owner_placeholder"), autocomplete: "off" });
    return h("div", { class: "ob-form" },
      field(t("onboard.guard.owner_label"), owner, t("onboard.guard.owner_hint")),
      h("div", { class: "actions" }, h("button", { class: "primary", type: "button", onclick: async (e) => {
        e.currentTarget.disabled = true;
        try { enrollment = await api("POST", "/api/guard/enroll", { ownerUserId: owner.value.trim() }); redraw(); }
        catch (error) { toast(error.message, true); e.currentTarget.disabled = false; }
      } }, t("onboard.guard.show_qr"))));
  }
  const code = h("input", { inputmode: "numeric", autocomplete: "one-time-code", placeholder: t("onboard.guard.code_placeholder"), maxlength: "7", class: "code" });
  const confirmCode = async () => {
    try {
      state = await api("POST", "/api/guard/enroll/confirm", { code: code.value });
      enrollment = null; toast(t("onboard.guard.enabled")); updateDashboard(); onDone?.();
    } catch (error) { toast(error.message, true); code.select(); }
  };
  // QR — картинкой: SVG сервера идёт адресом data:, как файл изображения, и разметкой
  // страницы не становится (скрипты и ссылки в <img> не исполняются). Секрет тем же
  // текстом — в шаге «Отсканируйте», поэтому подпись картинке не нужна.
  const qr = h("img", { class: "qr", alt: "", src: `data:image/svg+xml,${encodeURIComponent(enrollment.qr)}` });
  return h("div", { class: "ob-enroll" }, qr,
    h("div", {},
      h("ol", { class: "ob-howto" },
        h("li", {}, t("onboard.guard.step_app")),
        h("li", {}, t("onboard.guard.step_scan"), " ", h("code", { class: "secret" }, enrollment.secret)),
        h("li", {}, t("onboard.guard.step_code"))),
      h("div", { class: "inline" }, code, h("button", { class: "primary", type: "button", onclick: confirmCode }, t("onboard.guard.confirm"))),
      h("p", { class: "hint" }, t("onboard.guard.secret_note"))));
}
