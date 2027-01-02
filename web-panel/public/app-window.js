// Страница панели: «Настройки» → «Окно Liver» (web-panel/server-window.mjs) — каким окном открывать Liver, готово ли
// новое на этом компьютере, а если нет — почему, что с этим сделать и «Проверить снова».
"use strict";

/** Человек прочёл, что значка на его рабочем столе не будет. Переходит вместе с видом из окна в окно (window-view.js). */
const TRAY_TOLD_KEY = "liver.tray_told";
let trayMissing = false;
/** Узнать, есть ли место значку: один раз за страницу и только пока человек не прочёл ответа. */
async function askTray() {
  try { if (!IN_LIVER_APP || localStorage.getItem(TRAY_TOLD_KEY)) return; } catch { return; } // не запомнить — говорили бы каждый раз
  trayMissing = (await api("GET", "/api/window/tray")).shown === false;
  if (trayMissing) updateDashboard();
}

/** Записка на обзоре: закрытое окно вернёт только новый запуск Liver. */
function trayNote() {
  if (!trayMissing) return null;
  return cachedNote("no-tray", () => h("div", { class: "callout banner", "data-note": "no-tray" },
    h("div", { class: "banner-text" }, h("strong", {}, t("window.no_tray_title")), h("span", {}, t("window.no_tray_text"))),
    h("button", { type: "button", "data-act": "tray-told", onclick: () => {
      trayMissing = false;
      try { localStorage.setItem(TRAY_TOLD_KEY, "1"); } catch { /* хранилище закрыто — скажем снова */ }
      updateDashboard();
    } }, t("update.ok"))));
}

async function windowCard() {
  const first = await api("GET", "/api/window").catch(() => null); // не ответил — карточки нет
  if (!first || first.state === "unsupported") return null;
  const card = h("div", { class: "card", "data-card": "window" });
  if (first.state === "headless") {
    card.append(h("h2", {}, t("settings.window.title")), h("p", { class: "muted", "data-window": "headless" }, t("settings.window.headless")));
    return card;
  }

  /** Выбор действует со следующего открытия. Открываем сразу, если окно можно сменить и на странице нечего терять. */
  const choose = (on) => async (e) => {
    e.currentTarget.disabled = true;
    try {
      const v = await api("PUT", "/api/window", { on });
      if (IN_LIVER_APP) keepWindowView();
      const ready = !on || v.state === "ready" || v.state === "unchecked";
      if (IN_LIVER_APP && on !== IN_NEW_WINDOW && v.canReopen && ready && !LiverUnfinished.held()) {
        await saveWindowView().catch(() => { /* другое окно откроется с прежним видом */ });
        await api("POST", "/api/window/reopen", {});
        location.assign("/liver-quit"); // перехватывает программа: окно закрывается и открывается другим
        return;
      }
      paint(v);
    } catch (error) { toast(error.message, true); render(); }
  };

  const status = (v) => {
    if (v.working) return h("p", { class: "callout", role: "status", "data-window": "working" }, t("settings.window.working"));
    if (v.state === "failed") return h("p", { class: "callout danger", "data-window": v.reason }, t("settings.window.failed"), " ", t(`settings.window.reason.${v.reason}`));
    if (v.state === "absent") return h("p", { class: "callout", role: "status", "data-window": "absent" }, t("settings.window.absent"));
    if (IN_LIVER_APP && v.on !== IN_NEW_WINDOW) return h("p", { class: "callout", role: "status", "data-window": "later" }, t("settings.window.later"));
    return null;
  };

  const paint = (v) => {
    const failed = v.state === "failed";
    const option = (on, label) => h("button", { type: "button", "data-window-choice": on ? "new" : "old", "aria-pressed": v.on === on ? "true" : "false",
      disabled: on && failed && !v.on, onclick: v.on === on ? null : choose(on) }, t(label));
    card.replaceChildren(...[
      h("h2", {}, t("settings.window.title")),
      h("div", { class: "seg", role: "group", "aria-label": t("settings.window.title") }, option(false, "settings.window.old"), option(true, "settings.window.new")),
      h("p", { class: "muted" }, t("settings.window.text")),
      status(v),
      failed && v.command ? h("p", {}, t("settings.window.command"), " ", h("code", { class: "mono command" }, v.command), " ", copyButton(v.command)) : null,
      failed ? h("div", { class: "actions" }, h("button", { type: "button", "data-act": "window-check", disabled: v.working, onclick: async (e) => {
        e.currentTarget.disabled = true;
        try { paint(await api("POST", "/api/window/check", {})); follow(); } catch (error) { toast(error.message, true); paint(v); }
      } }, t("settings.window.check"))) : null,
      failed && v.detail ? techDetails([[t("settings.window.detail"), v.detail]], t("common.details"), "settings:window") : null,
    ].filter(Boolean));
  };
  // Ход проверки — разовыми опросами страницы (polls.js): в скрытом окне они ждут возврата.
  const follow = () => LiverPolls.later(1000, async () => {
    if (!card.isConnected) return;
    const v = await api("GET", "/api/window").catch(() => null); // не ответил — спросим в следующий раз
    if (v) paint(v);
    if (!v || v.working) follow();
  });
  paint(first);
  if (first.working) follow();
  return card;
}
