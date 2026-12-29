// Страница панели: «Настройки» → «Права администратора (Windows)» (web-panel/server-elevation.mjs).
// Выключатель, что сейчас — словами, и одна кнопка, если права нужны, а их нет. Переключение
// перезапускает Liver: права меняются только у нового процесса. Техника — под «Подробнее».
"use strict";

async function elevationCard() {
  const info = await api("GET", "/api/elevation").catch(() => null); // не ответил — карточки нет, как не на Windows
  if (!info?.supported) return null;
  const on = info.wanted === true;
  const card = h("div", { class: "card", "data-card": "elevation" });
  const change = (want) => async (e) => {
    if (!confirm(t(want ? "settings.elevation.confirm_on" : "settings.elevation.confirm_off"))) return;
    e.currentTarget.disabled = true;
    const before = await healthAnswer().catch(() => null); // без прежней метки ожидание перезапуска всё равно идёт
    try {
      const result = await withCode(() => api("PUT", "/api/elevation", { on: want }));
      if (result.restarting) { toast(t(want ? "settings.elevation.restarting_on" : "settings.elevation.restarting_off")); watchRestart(before?.boot ?? null); }
      else if (result.restartError) toast(t("settings.elevation.restart_failed", { reason: result.restartError }), true);
      else toast(t("settings.elevation.saved"));
    } catch (error) { toast(error.message, true); }
    if (card.isConnected) card.replaceWith(await elevationCard() ?? h("span"));
  };
  const fix = ["missing", "restart"].includes(info.state)
    ? h("div", { class: "actions" }, h("button", { type: "button", class: "primary", "data-act": "elevation-fix", onclick: change(true) }, t("settings.elevation.fix")))
    : info.state === "off_pending"
      ? h("div", { class: "actions" }, h("button", { type: "button", "data-act": "elevation-restart", onclick: change(false) }, t("settings.elevation.restart")))
      : null;
  const warn = ["missing", "restart", "no_admin", "off_pending", "unknown"].includes(info.state);
  card.append(
    h("h2", {}, t("settings.elevation.title")),
    h("p", {}, t("settings.elevation.text")),
    h("p", { class: "callout" }, t("settings.elevation.risk")),
    h("p", { class: "muted" }, t("settings.elevation.bypass")),
    h("h3", {}, t("settings.elevation.switch")),
    h("div", { class: "seg", role: "group", "aria-label": t("settings.elevation.switch") },
      h("button", { type: "button", "aria-pressed": on ? "false" : "true", onclick: on ? change(false) : null }, t("settings.elevation.off")),
      h("button", { type: "button", "aria-pressed": on ? "true" : "false", onclick: on ? null : change(true) }, t("settings.elevation.on"))),
    h("p", { class: warn ? "callout danger" : "muted", "data-elevation": info.state }, t(`settings.elevation.state_${info.state}`)),
    fix,
    h("p", { class: "muted" }, t("settings.elevation.agents_note")),
    h("details", {}, h("summary", {}, t("settings.elevation.details")),
      h("p", { class: "muted" }, t("settings.elevation.how")),
      h("p", { class: "muted" }, t("settings.elevation.limits"))));
  return card;
}
