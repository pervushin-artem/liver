// «Пауза агентов» (docs/ЭКСПЛУАТАЦИЯ.md): выключатель в шапке, окно выбора «когда снять» и
// плашка, пока пауза стоит или агенты возвращаются. Что на паузе, говорит снимок
// (GET /api/status → pause, console-core/agent-pause.mjs pauseView); включает и снимает
// команда пульта pause — её исполняет супервизор. Пункт «Пауза агентов…» меню значка в трее
// (desktop/main.mjs) открывает то же окно событием liver:pause-menu.

function pauseDuration(minutes) {
  const m = Math.max(0, Number(minutes) || 0);
  return m < 60 ? t("pause.web.duration_min", { minutes: m }) : t("pause.web.duration_hours", { hours: Math.floor(m / 60), minutes: m % 60 });
}

function pauseClock(iso) {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Ближайший момент HH:MM — сегодня или, если уже прошёл, завтра. */
function pauseUntilIso(hhmm, now = new Date()) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? ""));
  if (!m) return null;
  const at = new Date(now);
  at.setHours(Number(m[1]), Number(m[2]), 0, 0);
  if (at <= now) at.setDate(at.getDate() + 1);
  return at.toISOString();
}

let pauseAsked = false;

function openPauseDialog() {
  if (fleet?.pause?.active) { renderPause(); return; }
  let mode = "manual";
  const dialog = h("dialog", { class: "log-dialog stop-dialog pause-dialog" });
  const until = h("input", { type: "time", class: "pause-input", "aria-label": t("pause.web.until"), value: pauseClock(new Date(Date.now() + 2 * 3600_000)) });
  const program = h("input", { type: "text", class: "pause-input", maxlength: "64", placeholder: t("pause.web.program_placeholder") });
  const error = h("p", { class: "callout danger", hidden: true });
  const choices = h("div", { class: "choices" });
  const paint = () => setChildren(choices,
    choice({ selected: mode === "manual", title: t("pause.web.choose_manual"), onpick: () => { mode = "manual"; paint(); } }),
    choice({ selected: mode === "until", title: t("pause.web.choose_until"), extra: mode === "until" ? until : null, onpick: () => { mode = "until"; paint(); } }),
    choice({ selected: mode === "program", title: t("pause.web.choose_program"), extra: mode === "program" ? program : null, onpick: () => { mode = "program"; paint(); program.focus(); } }));
  paint();
  // Поле внутри выбора: клик по нему не должен перерисовывать выбор (и терять ввод).
  for (const input of [until, program]) input.addEventListener("click", (e) => e.stopPropagation());
  const cancel = h("button", { type: "button", onclick: () => dialog.close() }, t("pause.web.cancel"));
  const go = h("button", { type: "button", class: "danger-solid" }, t("pause.web.start"));
  go.addEventListener("click", async () => {
    const value = mode === "until" ? (pauseUntilIso(until.value) ? `until:${pauseUntilIso(until.value)}` : null)
      : mode === "program" ? (program.value.trim() ? `program:${program.value.trim()}` : null) : "on";
    if (!value) { error.textContent = t(mode === "until" ? "pause.error.bad_until" : "pause.error.bad_program"); error.hidden = false; return; }
    dialog.close();
    await runAction("pause", null, value, document.getElementById("pause-btn"));
  });
  dialog.append(h("h2", {}, t("pause.web.choose_title")), h("p", { class: "muted" }, t("pause.web.choose_text")), choices, error,
    h("div", { class: "update-actions" }, cancel, go));
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

/** Выключатель в шапке и плашка — по снимку флота; зовётся при каждом обновлении снимка. */
function renderPause() {
  if (pauseAsked && fleet) { pauseAsked = false; openPauseDialog(); }
  const button = document.getElementById("pause-btn");
  const banner = document.getElementById("pause-banner");
  if (!button || !banner) return;
  const pause = fleet?.pause ?? null;
  const running = Boolean(fleet?.supervisor?.running);
  const active = Boolean(pause?.active);
  button.hidden = !running && !active;
  button.classList.toggle("on", active);
  button.setAttribute("aria-pressed", active ? "true" : "false");
  button.title = t("pause.web.hint");
  button.querySelector("span").textContent = t(active ? "pause.web.switch_on" : "pause.web.switch");
  if (!pause || (!active && !pause.resuming)) { banner.hidden = true; banner.replaceChildren(); return; }
  banner.hidden = false;
  if (pause.resuming) {
    banner.replaceChildren(h("span", {}, t("pause.web.resuming", { done: pause.resumed, total: pause.toResume })));
    return;
  }
  const lines = pause.agents.map((a) => `${a.name} (${t(`pause.web.was.${a.was}`)}${a.background.length ? `; ${t("pause.web.background", { list: a.background.slice(0, 2).join("; ") })}` : ""})`);
  const end = pause.until ? t("pause.web.banner_until", { time: pauseClock(pause.until) })
    : pause.program ? t(pause.programSeen ? "pause.web.banner_program" : "pause.web.banner_program_wait", { program: pause.program }) : "";
  const resume = h("button", { type: "button", class: "small primary", onclick: (e) => runAction("pause", null, "off", e.currentTarget) }, t("pause.web.resume"));
  banner.replaceChildren(
    h("div", { class: "pause-text" },
      h("b", {}, t("pause.web.banner", { duration: pauseDuration(pause.minutes) }), end ? ` ${end}` : ""),
      h("span", { class: "pause-list" }, pause.agents.length ? t("pause.web.stopped", { list: lines.join(", ") }) : t("pause.web.stopped_none"))),
    resume);
}

document.getElementById("pause-btn")?.addEventListener("click", () => {
  if (fleet?.pause?.active) runAction("pause", null, "off", document.getElementById("pause-btn"));
  else openPauseDialog();
});
// Окно могли открыть этим самым пунктом меню: снимка и словаря ещё нет — диалог покажет renderPause.
window.addEventListener("liver:pause-menu", () => { if (fleet) openPauseDialog(); else pauseAsked = true; });
// Длительность на плашке — раз в полминуты, без запроса: минуты считает страница от начала паузы.
// Опрос страницы (polls.js): в скрытом окне не тикает.
LiverPolls.every(30_000, () => {
  const pause = fleet?.pause;
  if (!pause?.active || !pause.since) return;
  pause.minutes = Math.max(0, Math.floor((Date.now() - Date.parse(pause.since)) / 60_000));
  renderPause();
});
