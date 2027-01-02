// Страница панели: «Место на диске» (#/disk) и переезд папок.
"use strict";

// --- Место на диске ------------------------------------------------------------------
function bytesText(n) {
  const units = [t("disk.unit.b"), t("disk.unit.kb"), t("disk.unit.mb"), t("disk.unit.gb")];
  let value = Number(n) || 0;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
  return `${value >= 100 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

// Каталоги агентов по проектам: у прежних установок они лежат по движкам. Кто посреди хода,
// видно до начала: переезд ждёт их (до LAYOUT_WAIT_MINUTES) или прерывает сразу — с
// предупреждением. Во время переезда — его шаги из projects-move.progress.json; сервер панели
// останавливается только на перекладку папок, страница ждёт его и перечитывается. Неудача —
// простыми словами по коду (disk.layout.fail.<код>), а не текстом журнала.
const LAYOUT_WAIT_MINUTES = 15;
const LAYOUT_FAILURES = ["busy-timeout", "quit-no-answer", "quit-partial", "service-stayed", "service-unknown", "folder-busy", "agents-alive", "stranded"];

function layoutStepText(progress) {
  const p = progress ?? {};
  if (p.step === "waiting") return t("disk.layout.step.waiting", { names: p.names || "—", time: p.until ? clock(p.until) : "—" });
  if (p.step === "stopping") {
    if (!p.total) return t("disk.layout.step.stopping_start");
    return p.waiting ? t("disk.layout.step.stopping_wait", { done: p.done, total: p.total, names: p.waiting }) : t("disk.layout.step.stopping", { done: p.done, total: p.total });
  }
  if (["moving", "starting", "restoring", "done", "failed"].includes(p.step)) return t(`disk.layout.step.${p.step}`);
  return t("disk.layout.step.launching");
}

function layoutFailureText(failure) {
  if (!LAYOUT_FAILURES.includes(failure.code)) return t("disk.layout.failed", { error: failure.error });
  const params = Object.fromEntries(Object.entries(failure.params ?? {}).map(([k, v]) => [k, v === "" ? t("disk.layout.nobody") : v]));
  return t(`disk.layout.fail.${failure.code}`, { names: t("disk.layout.nobody"), ...params });
}

let layoutFollow = null;
let layoutWatch = null;
const layoutBusyKey = (view) => (view.busy ?? []).map((a) => a.key).join("|");
function layoutCard(layout) {
  if (!layout.available) return null;
  const card = h("div", { class: "card", "data-card": "layout" });
  let offline = false;
  let starting = false;
  let shown = layout;
  const render = (view) => { shown = view; card.replaceChildren(...layoutCardBody(view, start)); };
  // Следить за переездом: шаги — по мере записи; сервер вернулся с итогом — перечитать.
  // Оба опроса — опросы страницы (polls.js): в скрытом окне не спрашивают, false — конец.
  const follow = (view) => {
    layoutWatch?.stop();
    layoutFollow?.stop();
    let last = view;
    layoutFollow = LiverPolls.every(2000, async () => {
      if (!card.isConnected) return false;
      try {
        const now = await api("GET", "/api/layout");
        offline = false;
        if (now.available && now.moving) { last = now; render(now); return true; }
        location.reload();
        return false;
      } catch (e) {
        if (e.status === 401) return false;
        // Сервер панели остановлен на перекладку папок: последний шаг остаётся с пометкой.
        offline = true;
        render({ ...last, offline });
        return true;
      }
    });
  };
  // До начала: кто занят — заново каждые несколько секунд, пока страница открыта; выбор
  // «подождать / остановить сейчас» появляется и исчезает вслед за ними.
  const watch = () => {
    layoutWatch?.stop();
    layoutWatch = LiverPolls.every(4000, async () => {
      if (!card.isConnected) return false;
      if (starting) return true;
      let now;
      try { now = await api("GET", "/api/layout"); } catch (e) { return e.status !== 401; }
      if (starting || !card.isConnected) return true;
      if (!now.available) { card.remove(); return false; }
      // follow() снимает и этот опрос.
      if (now.moving) { render(now); follow(now); return false; }
      if (layoutBusyKey(now) !== layoutBusyKey(shown)) render(now);
      return true;
    });
  };
  // interrupt — только «Остановить сейчас»: без него сервер сам проверяет, не занят ли кто
  // прямо сейчас, и при занятых отвечает 409 — страница снова показывает выбор.
  async function start(options, buttons) {
    starting = true;
    for (const b of buttons) b.disabled = true;
    try { await api("POST", "/api/layout", options); } catch (e) {
      starting = false;
      toast(e.message, true);
      if (e.status === 409) {
        try {
          const now = await api("GET", "/api/layout");
          if (now.available && now.moving) { render(now); follow(now); return; }
          if (now.available) { render(now); return; }
        } catch { /* ниже — прежние кнопки */ }
      }
      for (const b of buttons) b.disabled = false;
      return;
    }
    const view = { ...layout, moving: true, progress: null, failure: null, busy: [] };
    render(view);
    follow(view);
  }
  render(layout);
  if (layout.moving) follow(layout);
  else watch();
  return card;
}

function layoutCardBody(view, start) {
  const head = h("h2", {}, t("disk.layout.title"));
  if (view.moving) {
    return [head, h("p", { class: "callout", role: "status", "data-layout": "progress" }, h("strong", {}, t("disk.layout.running")), " ", layoutStepText(view.progress)),
      view.offline ? h("p", { class: "hint" }, t("disk.layout.offline")) : null].filter(Boolean);
  }
  const error = view.failure ? h("p", { class: "callout danger", "data-layout": "failure" }, layoutFailureText(view.failure)) : null;
  const text = h("p", {}, t("disk.layout.text", { count: view.agents }));
  const busy = view.busy ?? [];
  if (!busy.length) {
    const go = h("button", { type: "button", class: "primary", "data-act": "layout-go" }, t("disk.layout.go"));
    go.addEventListener("click", () => { if (confirm(t("disk.layout.confirm"))) start({ wait: 0 }, [go]); });
    return [head, error, text, h("div", { class: "actions" }, go)].filter(Boolean);
  }
  const names = busy.map((a) => a.name).join(", ");
  const wait = h("button", { type: "button", class: "primary", "data-act": "layout-wait" }, t("disk.layout.wait", { minutes: LAYOUT_WAIT_MINUTES }));
  const now = h("button", { type: "button", class: "danger", "data-act": "layout-now" }, t("disk.layout.now"));
  wait.addEventListener("click", () => start({ wait: LAYOUT_WAIT_MINUTES }, [wait, now]));
  now.addEventListener("click", () => { if (confirm(t("disk.layout.now_confirm", { names }))) start({ wait: 0, interrupt: true }, [wait, now]); });
  return [head, error, text,
    h("div", { class: "callout", "data-layout": "busy" }, h("strong", {}, t("disk.layout.busy_title", { count: busy.length })), " ", names),
    h("p", { class: "hint" }, t("disk.layout.busy_hint", { minutes: LAYOUT_WAIT_MINUTES })),
    h("div", { class: "actions" }, wait, now)].filter(Boolean);
}

// Главное — сколько занимает каждый агент; id агента — в подсказке, проект — названием, пути
// папок — под «Подробнее» с копированием. Время подсчёта — «5 мин назад», точное — в подсказке.
let diskCounting = false;   // «Пересчитать» нажато: ответ ещё идёт, куда бы человек ни ушёл
async function recountDisk() {
  const redraw = () => { if (routePathOf() === "/disk") drawSection("/disk"); };
  diskCounting = true;
  redraw();
  try { remember("/api/disk", await api("POST", "/api/disk/refresh")); } catch (error) { toast(error.message, true); }
  diskCounting = false;
  redraw();
}
function viewDisk() {
  const { part, waiting } = PageParts;
  const layout = known("/api/layout"), data = known("/api/disk");
  const head = part("head", [diskCounting, Boolean(data)], () => h("div", { class: "page-head" }, h("h1", {}, t("disk.title")),
    h("button", { type: "button", class: "btn", "data-act": "disk-refresh", disabled: diskCounting || !data, onclick: recountDisk }, t(diskCounting ? "disk.counting" : "disk.refresh"))));
  const move = layout?.available ? [part("layout", layout, () => layoutCard(layout))] : [];
  if (!data) return [head, h("p", { class: "lead", role: "status" }, t("disk.counting")), ...move, waiting("agents", t("disk.agents"), 6), waiting("folders", t("disk.folders"), 5)];
  const total = data.roots.reduce((sum, r) => sum + r.bytes, 0);
  const counted = new Date(data.computedAt);
  const countedNow = AgentDash.countedText(data.computedAt, Date.now());
  const names = data.agents.map((a) => state.projects.find((p) => p.id === a.project)?.name ?? a.project ?? "—");
  return [head,
    part("lead", [data.computedAt, total], () => h("p", { class: "lead" }, t("disk.lead", { total: bytesText(total) }), countedNow ? " " : null,
      countedNow ? liveText(h("span", { class: "muted", "data-live": "disk-counted", title: counted.toLocaleString(uiLocale()) }), (at) => AgentDash.countedText(data.computedAt, at)) : null)),
    ...move,
    part("agents", [data.agents, names], () => diskAgentsCard(data.agents, names)),
    part("folders", [data.roots, data.otherClaude, data.otherCodex], () => h("div", { class: "card", "data-card": "folders" }, h("h2", {}, t("disk.folders")),
      h("table", { class: "disk-table" }, h("tbody", {}, data.roots.map((r) => h("tr", {}, h("td", {}, t(`disk.root.${r.id}`)), h("td", { class: "num" }, bytesText(r.bytes)))))),
      h("p", { class: "hint" }, t("disk.other", { claude: bytesText(data.otherClaude), codex: bytesText(data.otherCodex) })),
      techDetails(data.roots.map((r) => [t(`disk.root.${r.id}`), r.path]), t("disk.where"), "disk:paths"))),
    h("div", { class: "callout" }, t("disk.note"))];
}
function diskAgentsCard(list, projectNames) {
  const rows = list.map((a, i) => h("tr", { "data-agent": a.name },
    h("td", { title: a.name }, h("strong", {}, a.purpose || a.name)),
    h("td", {}, projectNames[i]),
    h("td", { class: "num" }, bytesText(a.stateBytes)),
    h("td", { class: "num" }, bytesText(a.transcriptBytes)),
    h("td", { class: "num" }, h("strong", {}, bytesText(a.stateBytes + a.transcriptBytes)))));
  const agents = rows.length
    ? h("div", { class: "table-scroll" }, h("table", { class: "disk-table" }, h("thead", {}, h("tr", {}, [t("disk.col.agent"), t("disk.col.project"), t("disk.col.files"), t("disk.col.transcripts"), t("disk.col.total")].map((x, i) => h("th", { class: i > 1 ? "num" : null }, x)))),
      h("tbody", {}, rows)))
    : h("div", { "data-empty": "agents" }, h("p", { class: "muted" }, t("disk.no_agents")),
      h("div", { class: "actions" }, h("a", { class: "btn primary", href: "#/new-agent?fresh=1" }, t("nav.new_agent"))));
  return h("div", { class: "card" }, h("h2", {}, t("disk.agents")), agents,
    rows.length ? techDetails(list.map((a) => [a.purpose || a.name, a.name]), t("disk.ids"), "disk:ids") : null);
}
