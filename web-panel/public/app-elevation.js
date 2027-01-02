// Страница панели: «Настройки» → «Права администратора» (web-panel/server-elevation.mjs).
// Выключатель и одна фраза о выбранном положении: что оно даёт и чего стоит; кнопка — если права нужны,
// а их нет. Переключение перезапускает Liver: права меняются только у нового процесса. Остальное — под «Подробнее».
"use strict";

async function elevationCard() {
  const info = await api("GET", "/api/elevation").catch(() => null); // не ответил — карточки нет, как не на Windows
  if (!info?.supported) return null;
  const on = info.wanted === true;
  const card = h("div", { class: "card", "data-card": "elevation", "data-elevation": info.state });
  const doing = h("p", { class: "callout", role: "status", "data-elevation-doing": "", hidden: true });
  const refreshCard = async () => { if (card.isConnected) card.replaceWith(await elevationCard() ?? h("span")); };
  let asked = false; // спросила эта карточка: чем кончилось, скажет ответ на её запрос
  let sent = false;  // её запрос у сервера; пока человек вводит код, спрашивать не о чем
  // Права меняются (хотя бы и из другого окна): кнопки ждут, а чего ждут — словами сервера.
  const show = (step) => {
    for (const button of card.querySelectorAll("button")) button.disabled = true;
    doing.hidden = !step;
    doing.textContent = step ? t(`settings.elevation.doing_${step}`) : "";
  };
  const follow = () => LiverPolls.later(1000, async () => {
    if (!card.isConnected || (asked && !sent)) return;
    const now = await api("GET", "/api/elevation").catch(() => null); // не ответил — спросим в следующий раз
    if (now && !now.doing && !asked) { await refreshCard(); return; }
    if (now) show(now.doing);
    follow();
  });
  const change = (want) => async () => {
    if (!confirm(t(want ? "settings.elevation.confirm_on" : "settings.elevation.confirm_off"))) return;
    asked = true;
    show(null);
    const before = await healthAnswer().catch(() => null); // без прежней метки ожидание перезапуска всё равно идёт
    try {
      const result = await withCode(async () => {
        sent = true;
        follow();
        try { return await api("PUT", "/api/elevation", { on: want }); } finally { sent = false; }
      });
      if (result.restarting) { toast(t(want ? "settings.elevation.restarting_on" : "settings.elevation.restarting_off")); watchRestart(before?.boot ?? null); }
      else if (result.restartError) toast(t("settings.elevation.restart_failed", { reason: result.restartError }), true);
      else toast(t("settings.elevation.saved"));
    } catch (error) { toast(error.message, true); }
    await refreshCard();
  };
  const fix = ["missing", "restart"].includes(info.state)
    ? h("div", { class: "actions" }, h("button", { type: "button", class: "primary", "data-act": "elevation-fix", onclick: change(true) }, t("settings.elevation.fix")))
    : info.state === "off_pending"
      ? h("div", { class: "actions" }, h("button", { type: "button", "data-act": "elevation-restart", onclick: change(false) }, t("settings.elevation.restart")))
      : null;
  const warn = ["missing", "restart", "no_admin", "off_pending", "unknown"].includes(info.state);
  // Что права дают (или чего без них нельзя) — только когда так и есть; цена — пока они выбраны.
  const words = [["on", "off"].includes(info.state) ? t(`settings.elevation.text_${info.state}`) : "", on ? t("settings.elevation.price") : ""].filter(Boolean);
  addChildren(card,
    h("h2", {}, t("settings.elevation.title")),
    h("div", { class: "seg", role: "group", "aria-label": t("settings.elevation.title") },
      h("button", { type: "button", "aria-pressed": on ? "false" : "true", onclick: on ? change(false) : null }, t("settings.elevation.off")),
      h("button", { type: "button", "aria-pressed": on ? "true" : "false", onclick: on ? null : change(true) }, t("settings.elevation.on"))),
    words.length ? h("p", { class: "muted", "data-elevation-text": on ? "on" : "off" }, words.join(" ")) : null,
    warn ? h("p", { class: "callout danger" }, t(`settings.elevation.state_${info.state}`)) : null,
    fix,
    doing,
    h("details", {}, h("summary", {}, t("settings.elevation.details")),
      h("p", { class: "muted" }, t("settings.elevation.bypass")),
      h("p", { class: "muted" }, t("settings.elevation.agents_note")),
      h("p", { class: "muted" }, t("settings.elevation.how")),
      h("p", { class: "muted" }, t("settings.elevation.limits"))));
  if (info.doing) { show(info.doing); follow(); }
  return card;
}
