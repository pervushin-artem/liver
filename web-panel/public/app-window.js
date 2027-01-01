// Страница панели: «Настройки» → «Новое окно Liver» (web-panel/server-window.mjs) — почему своя оболочка окна
// не готова, что с этим сделать и «Проверить снова». Готова или ещё ставится сама — карточки нет.
"use strict";

async function windowCard() {
  const first = await api("GET", "/api/window").catch(() => null); // не ответил — карточки нет
  if (first?.state !== "failed") return null;
  const card = h("div", { class: "card", "data-card": "window" });
  const paint = (v) => {
    const failed = v.state === "failed";
    card.replaceChildren(...[
      h("h2", {}, t("settings.window.title")),
      h("p", { class: "muted" }, t("settings.window.text")),
      v.working ? h("p", { class: "callout", role: "status", "data-window": "working" }, t("settings.window.working"))
        : failed ? h("p", { class: "callout danger", "data-window": v.reason }, t("settings.window.failed"), " ", t(`settings.window.reason.${v.reason}`))
          : h("p", { class: "callout", role: "status", "data-window": v.state }, t("settings.window.ready")),
      failed && v.command ? h("p", {}, t("settings.window.command"), " ", h("code", { class: "mono" }, v.command), " ", copyButton(v.command)) : null,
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
