// Страница панели: карточка «Модели на этом компьютере» в «Настройках».
"use strict";

// --- Модели на этом компьютере --------------------------------------------------------
// Движок llama.cpp и модель ставятся кнопкой (console-core/model-install.mjs) в фоне; карточка
// сама следит за ходом. Первый ответ сервера — до 20 с (узнаёт железо): до него — «Смотрю…».
// На Windows — предупреждение: песочница там не мешает агенту читать файлы и ходить в сеть.
let localTimer = null;
/** Размер без лишнего «.0»: «16 ГБ», «5.3 ГБ». */
const sizeText = (n) => bytesText(n).replace(/[.,]0(?= )/, "");

/** Сервер моделей одним словом: off, starting, loading, ready, sleeping, error. */
function localServerCode(server, enabled = server?.enabled) {
  if (!enabled) return "off";
  if (server?.configError) return "error";
  if (!server?.running) return "starting";
  const s = server.state ?? server.status?.state ?? null;
  if (s === "ready") return "ready";
  if (s === "sleeping") return "sleeping";
  if (s === "failed" || s === "backoff") return "error";
  if (s === "verifying" || s === "loading" || s === "waking") return "loading";
  return "starting";
}

/**
 * Вид последней ошибки сервера моделей — простыми словами. external — модель из Ollama или LM
 * Studio: у неё нет «Скачать заново», выход — выбрать другую или скачать из каталога.
 */
function localErrorKind(kind, { external = false } = {}) {
  if (!kind) return "";
  if (kind === "out_of_memory") return t("local.error_kind.memory");
  if (external) {
    if (/^external/.test(kind)) return t("local.error_kind.external");
    if (/^(engine|cuda)/.test(kind)) return t("local.error_kind.engine_external");
    return t("local.error_kind.external_engine");
  }
  if (/^(engine|cuda)/.test(kind)) return t("local.error_kind.engine");
  if (/^external/.test(kind)) return t("local.error_kind.external");
  if (/^model/.test(kind)) return t("local.error_kind.model");
  return t("local.error_kind.other");
}

function localEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  return seconds < 60 ? t("local.eta_less_minute") : t("local.eta_minutes", { min: Math.ceil(seconds / 60) });
}

/** Строка о железе: что за компьютер и что ему подходит. */
function localHardwareText(v, installed) {
  const rec = v.recommendation ?? {};
  if (!rec.available) return t(`models.install.error.${rec.reason ?? "unsupported_platform"}`, { target: rec.target ?? "?" });
  const gpu = v.hardware?.gpu;
  const ram = sizeText(v.hardware?.ramBytes);
  const pc = gpu?.unifiedMemory ? t("local.hw.apple", { name: gpu.name ?? "Apple", ram })
    : gpu?.vramBytes ? t("local.hw.gpu", { name: gpu.name ?? "?", vram: sizeText(gpu.vramBytes), ram })
      : t("local.hw.cpu", { ram });
  if (installed) return pc;   // модель уже стоит: что подойдёт, говорить поздно
  const best = rec.recommended ? v.models.find((m) => m.id === rec.recommended.model) : null;
  if (best) return `${pc} ${t(rec.recommended.backend === "cpu" ? "local.hw.fits_cpu" : "local.hw.fits", { model: best.name })}`;
  const main = v.models.find((m) => m.role === "default");
  const offer = rec.models?.find((m) => m.id === main?.id);
  const fit = offer?.budgetBytes > 0 ? t("local.hw.no_fit", { model: main?.name ?? "?", need: sizeText(offer?.memoryBytes), have: sizeText(offer.budgetBytes) })
    : t("local.hw.no_fit_ram", { model: main?.name ?? "?", need: sizeText(offer?.memoryBytes), ram });
  return `${pc} ${fit}`;
}

/** Программы, из которых берутся уже скачанные модели (имена программ не переводятся). */
const LOCAL_SOURCES = Object.freeze({ ollama: "Ollama", lmstudio: "LM Studio" });

async function localModelsCard() {
  const card = h("div", { class: "card lm-card", id: "local-models", "data-card": "local-models" });
  let risky = false;   // галочка «всё равно маленькую»: переживает перерисовку карточки
  LiverUnfinished.own(card, "local-models", () => risky);
  const call = async (path, body, button) => {
    if (button) button.disabled = true;
    try { const v = await api("POST", path, body); paint(v); follow(v); return v; } catch (error) { toast(error.message, true); if (button) button.disabled = false; return null; }
  };
  const install = (model, anyway = false) => (e) => call("/api/local-models/install", { model: model.id, enable: true, anyway }, e.currentTarget);
  const accelerate = (e) => call("/api/local-models/acceleration", { enabled: true }, e.currentTarget);

  // Ускорение CUDA (только когда сервер говорит, что железо подходит и модель стоит на видеокарте):
  // предложение с размером, включено (и откат на Vulkan, если CUDA не запустилась), скачано, но не в работе.
  const accelBlock = (accel, status) => {
    if (!accel) return null;
    // Видеокарта NVIDIA, но CUDA не подходит: причина словами (драйвер, старая видеокарта, система).
    if (accel.state === "unavailable") {
      return h("div", { class: "lm-accel", "data-accel": "unavailable" }, h("h3", {}, t("local.accel.title")),
        h("p", { class: "muted" }, t(accel.reason ? `models.install.error.no_acceleration_${accel.reason}` : "models.install.error.no_acceleration")));
    }
    const cuda = accel.cuda ?? "";
    const size = sizeText(accel.installedBytes);
    // Стоит не та сборка (прежняя llama.cpp, другая линия CUDA) — «Включить» скачает новую: размер виден.
    const download = accel.downloadBytes > 0;
    return h("div", { class: "lm-accel", "data-accel": accel.state },
      h("h3", {}, t("local.accel.title")),
      accel.state === "none" ? h("p", {}, t("local.accel.offer", { cuda, download: sizeText(accel.downloadBytes), need: sizeText(accel.diskBytes) })) : null,
      accel.state === "active" ? h("p", {}, t("local.accel.active", { cuda })) : null,
      accel.state === "active" && status?.fallback ? h("p", { class: "callout danger", "data-warn": "cuda-fallback" }, t("local.accel.fallback")) : null,
      accel.state === "idle" ? h("p", {}, t("local.accel.idle", { cuda })) : null,
      h("div", { class: "actions" },
        accel.state !== "active" ? h("button", { type: "button", class: accel.state === "none" ? "primary" : "", "data-act": "accel-on", onclick: accelerate },
          download ? t("local.accel.install", { size: sizeText(accel.downloadBytes) }) : t("local.accel.enable")) : null,
        accel.state !== "none" ? h("button", { type: "button", class: "ghost", "data-act": "accel-off", onclick: (e) => {
          if (!confirm(t("local.accel.remove_confirm", { size }))) return;
          call("/api/local-models/acceleration", { enabled: false }, e.currentTarget);
        } }, t("local.accel.remove", { size })) : null));
  };

  const paint = (v) => {
    const head = [h("h2", {}, t("local.title")), h("p", { class: "muted" }, t("local.text"))];
    if (!v) { setChildren(card, ...head, h("p", { class: "lm-loading", role: "status" }, t("local.loading"))); return; }
    if (v.failed) {
      setChildren(card, ...head, h("p", { class: "callout danger", role: "alert" }, v.failed),
        h("div", { class: "actions" }, h("button", { type: "button", onclick: () => { paint(null); load(); } }, t("common.refresh"))));
      return;
    }
    const job = v.job;
    const running = job?.running === true;
    if (running) risky = false;   // установка уже идёт
    const rec = v.recommendation ?? {};
    const byId = (id) => v.models.find((m) => m.id === id);
    const stateOf = (id) => v.installed?.models?.find((m) => m.id === id) ?? null;
    const offerOf = (id) => rec.models?.find((m) => m.id === id) ?? null;
    const installed = v.models.filter((m) => stateOf(m.id)?.state === "installed");
    const activeId = v.installed?.config?.model ? v.models.find((m) => m.file === v.installed.config.model)?.id : null;
    const current = installed.find((m) => m.id === activeId) ?? installed[0] ?? null;
    const main = byId(rec.recommended?.model) ?? v.models.find((m) => m.role === "default");
    const small = v.models.find((m) => m.role === "use_anyway");
    // Уже скачанная модель Ollama или LM Studio в настройке: файл на месте, без копии.
    const ext = v.installed?.config?.external ?? null;
    const parts = [...head];

    if (v.platform === "win32" && rec.available) parts.push(h("div", { class: "callout danger lm-risk" }, h("strong", {}, t("local.windows.title")), t("local.windows.text")));
    parts.push(h("p", { class: "lm-hw" }, localHardwareText(v, Boolean(current || ext?.state === "present"))));
    if (rec.available) {
      parts.push(h("p", { class: "muted lm-license" }, t("local.license", { engine: v.engine?.name ?? "llama.cpp", engine_license: v.engine?.license ?? "MIT",
        model: (current ?? main)?.name ?? "?", model_license: (current ?? main)?.license ?? "?" })));
    }

    if (running) {
      const percent = job.total ? Math.min(100, Math.floor((job.done / job.total) * 100)) : 0;
      const model = byId(job.model);
      const bits = [job.total ? t("local.progress.bytes", { done: sizeText(job.done), total: sizeText(job.total) }) : "",
        job.speed ? t("local.progress.speed", { speed: sizeText(job.speed) }) : "", localEta(job.eta)].filter(Boolean);
      parts.push(h("div", { class: "lm-progress", role: "status" },
        h("b", {}, `${t(`models.install.step.${job.step}`)} ${model ? model.name : job.name ?? ""}`.trim()),
        h("div", { class: "lm-bar", "aria-hidden": "true" }, h("i", { style: `width:${percent}%` })),
        h("div", { class: "muted" }, [`${percent}%`, ...bits].join(" · ")),
        h("p", { class: "muted" }, t("local.progress.close_ok")),
        h("div", { class: "actions" }, h("button", { type: "button", "data-act": "cancel", onclick: (e) => call("/api/local-models/cancel", {}, e.currentTarget).then(() => load()) }, t("local.cancel")))));
    } else if (job?.step === "failed" && job.kind === "acceleration") {
      parts.push(h("div", { class: "callout danger", role: "alert", "data-warn": "accel-failed" }, h("strong", {}, t("local.accel.failed")), " ", job.error),
        h("div", { class: "actions" }, h("button", { type: "button", "data-act": "accel-retry", onclick: accelerate }, t("local.accel.retry"))));
    } else if (job?.step === "failed") {
      const model = byId(job.model);
      parts.push(h("div", { class: "callout danger", role: "alert" }, h("strong", {}, t("local.failed")), job.error),
        model ? h("div", { class: "actions" }, h("button", { type: "button", class: "primary", "data-act": "retry", onclick: install(model, model.role === "use_anyway") }, t("local.retry"))) : null);
    } else if (job?.step === "done" && job.result?.accelerationDropped) {
      parts.push(h("p", { class: "callout", "data-warn": "accel-dropped" }, t("local.accel.dropped", { why: job.result.accelerationDropped.text ?? "" })));
    } else if (job?.step === "cancelled") {
      parts.push(h("p", { class: "callout" }, t("models.install.step.cancelled")));
    }

    // Сервер моделей: состояние, память, причина ошибки — одна строка для своей и для уже скачанной модели.
    const serverLine = (external = false) => {
      const code = localServerCode(v.server);
      const status = v.server?.status;
      const memory = code !== "off" && status?.memory?.rssMb ? t("local.server.memory", { mb: status.memory.rssMb }) : "";
      const why = code === "error" ? localErrorKind(status?.lastError?.kind ?? (v.server?.configError ? "config" : ""), { external }) : "";
      return [h("p", { class: `lm-server lm-${code}`, "data-server": code }, h("span", { class: "dim" }, `${t("local.server.label")}: `),
        h("b", {}, t(`local.server.${code}`)), memory ? ` · ${memory}` : "", why ? ` — ${why}` : ""),
      code === "off" ? h("p", { class: "muted" }, t("local.server.off_hint")) : null];
    };
    const sourceName = (source) => LOCAL_SOURCES[source] ?? source ?? "";
    const onOff = () => (v.server?.enabled
      ? h("button", { type: "button", "data-act": "disable", onclick: (e) => {
        if (v.agents && !confirm(t("local.disable_confirm", { count: v.agents }))) return;
        call("/api/local-models/server", { enabled: false }, e.currentTarget);
      } }, t("local.disable"))
      : h("button", { type: "button", class: "primary", "data-act": "enable", onclick: (e) => call("/api/local-models/server", { enabled: true }, e.currentTarget) }, t("local.enable")));

    if (ext && !running) {
      // Уже скачанная модель: откуда, как в каталоге или своя, пропал ли файл; «Забыть» файл не стирает.
      const same = ext.catalogId ? byId(ext.catalogId) : null;
      const source = sourceName(ext.source);
      const present = ext.state === "present";
      parts.push(h("div", { class: "lm-installed", "data-external-use": ext.state },
        h("p", {}, h("b", {}, t("local.external.using", { model: ext.name ?? "?", source, size: sizeText(ext.size) }))),
        same ? h("p", { class: "muted" }, t(ext.source === "ollama" ? "local.external.catalog_ollama" : "local.external.catalog", { model: same.name }))
          : h("p", { class: "wz-warn", "data-warn": "own-model" }, t("local.external.own_warn")),
        present ? null : h("p", { class: "callout danger", role: "alert", "data-warn": `external-${ext.state}` }, t(ext.state === "changed" ? "local.external.changed" : "local.external.missing", { source })),
        ...(present ? serverLine(true) : []),
        h("div", { class: "actions" },
          present ? onOff() : null,
          h("button", { type: "button", class: "ghost", "data-act": "forget", onclick: (e) => {
            if (!confirm(t("local.external.forget_confirm", { model: ext.name ?? "?", source, count: v.agents ?? 0 }))) return;
            call("/api/local-models/remove", { what: "external" }, e.currentTarget);
          } }, t("local.external.forget"))),
        present ? accelBlock(v.acceleration, v.server?.status) : null));
    } else if (current && !running) {
      const code = localServerCode(v.server);
      const status = v.server?.status;
      parts.push(h("div", { class: "lm-installed" },
        h("p", {}, h("b", {}, t("local.installed", { model: current.name, size: sizeText(current.size) }))),
        ...serverLine(),
        h("div", { class: "actions" },
          onOff(),
          code === "error" ? h("button", { type: "button", "data-act": "retry", onclick: install(current, current.role === "use_anyway") }, t("local.retry")) : null,
          h("button", { type: "button", class: "ghost", "data-act": "remove", onclick: (e) => {
            if (!confirm(t("local.remove_confirm", { model: current.name, size: sizeText(current.size), count: v.agents ?? 0 }))) return;
            call("/api/local-models/remove", { what: "model", model: current.id }, e.currentTarget);
          } }, t("local.remove", { size: sizeText(current.size) }))),
        accelBlock(v.acceleration, status)));
    }
    // Предложение каталога: ничего не стоит — или уже скачанная модель пропала (выход «скачайте из каталога»).
    if (!running && rec.available && main && (ext ? ext.state !== "present" : !current)) {
      const recommended = rec.recommended?.model === main.id;
      const partial = stateOf(main.id)?.state === "partial";
      const lowDisk = Number.isFinite(v.disk?.freeBytes) && Number.isFinite(main.diskBytes) && v.disk.freeBytes < main.diskBytes;
      if (recommended) {
        parts.push(h("p", { class: "lm-size" }, t("local.size", { download: sizeText(main.downloadBytes ?? main.size), need: sizeText(main.diskBytes), free: v.disk?.freeBytes == null ? "?" : sizeText(v.disk.freeBytes) })),
          lowDisk ? h("p", { class: "callout danger", "data-warn": "disk" }, t("local.low_disk", { need: sizeText(main.diskBytes), free: sizeText(v.disk.freeBytes) })) : null,
          job?.step === "failed" ? null : h("div", { class: "actions" },
            h("button", { type: "button", class: "primary", "data-act": "install", onclick: install(main) }, t(partial ? "local.resume" : "local.install", { model: main.name }))));
      }
    }

    // «Всё равно маленькую»: только за галочкой, с цифрами памяти (4B выполняет внедрённую команду).
    if (!running && rec.available && small && stateOf(small.id)?.state !== "installed" && !current && !ext) {
      const offer = offerOf(small.id);
      const go = h("button", { type: "button", class: "danger", "data-act": "anyway", disabled: !risky, onclick: install(small, true) }, t("local.small.button", { model: small.name }));
      const box = h("input", { type: "checkbox", checked: risky, onchange: (e) => { risky = e.target.checked; go.disabled = !risky; } });
      parts.push(h("details", { class: "extra lm-small", open: !rec.recommended },
        h("summary", {}, t("local.small.summary")),
        h("p", { class: "wz-warn" }, offer?.budgetBytes > 0
          ? t("local.small.warn", { model: small.name, need: sizeText(offer.memoryBytes), have: sizeText(offer.budgetBytes) })
          : t("local.small.warn_ram", { model: small.name, need: sizeText(offer?.memoryBytes), ram: sizeText(v.hardware?.ramBytes) })),
        h("p", { class: "muted" }, t("local.size", { download: sizeText(small.downloadBytes ?? small.size), need: sizeText(small.diskBytes), free: v.disk?.freeBytes == null ? "?" : sizeText(v.disk.freeBytes) })),
        h("label", { class: "lm-check" }, box, ` ${t("local.small.confirm")}`),
        h("div", { class: "actions" }, go)));
    }

    // «Уже скачанные модели на этом компьютере»: Ollama и LM Studio, «Использовать» — на месте, без копии.
    if (v.external?.length) {
      const label = (m) => {
        const same = m.catalogId ? byId(m.catalogId) : null;
        // Ollama: sha из имени блоба — его сверил Ollama при скачивании, а не панель.
        if (same && m.verified) return h("span", { class: "lm-ext-kind", "data-kind": "catalog" }, t(m.verifiedBy === "ollama" ? "local.external.catalog_ollama" : "local.external.catalog", { model: same.name }));
        if (same) return h("span", { class: "lm-ext-kind", "data-kind": "maybe" }, t("local.external.maybe", { model: same.name }));
        return h("span", { class: "lm-ext-kind", "data-kind": "own" }, t("local.external.own"));
      };
      // Совпадение не проверено (своя или «похоже» по размеру — sha может не сойтись) — спросить заранее.
      const use = (m) => (e) => {
        const maybe = m.catalogId ? byId(m.catalogId) : null;
        if (!(maybe && m.verified)) {
          const ask = maybe ? t("local.external.maybe_confirm", { model: m.name, catalog: maybe.name }) : t("local.external.own_confirm", { model: m.name });
          if (!confirm(ask)) return;
        }
        call("/api/local-models/use", { id: m.id }, e.currentTarget);
      };
      const about = (m) => [m.info?.title, m.info?.sizeLabel, m.info?.quant, m.info?.architecture].filter(Boolean).filter((x, i, all) => all.indexOf(x) === i).join(" · ");
      parts.push(h("div", { class: "lm-external" }, h("h3", {}, t("local.external.title")),
        h("p", { class: "muted" }, t("local.external.hint")),
        h("ul", {}, v.external.map((m) => h("li", { "data-external": m.id },
          h("b", {}, `${sourceName(m.source)}: ${m.name}`), m.size ? ` · ${sizeText(m.size)}` : "",
          about(m) ? h("span", { class: "muted" }, ` · ${about(m)}`) : null, " — ", label(m), " ",
          m.inUse ? h("span", { class: "dim" }, t("local.external.in_use"))
            : h("button", { type: "button", class: "small", "data-act": "use-external", disabled: running, onclick: use(m) }, t("local.external.use"))))),
        v.external.some((m) => !m.catalogId) ? h("p", { class: "wz-warn" }, t("local.external.own_warn")) : null));
    }
    setChildren(card, parts);
  };

  // Следующий вопрос — разовым опросом страницы (polls.js): в скрытом окне он ждёт возврата.
  const follow = (v) => {
    localTimer?.stop();
    const busy = v?.job?.running || ["starting", "loading"].includes(localServerCode(v?.server));
    if (!busy) return;
    localTimer = LiverPolls.later(v?.job?.running ? 1000 : 4000, async () => {
      if (!card.isConnected) return;
      const next = await api("GET", "/api/local-models").catch(() => null);
      if (next) paint(next);
      follow(next ?? v);
    });
  };
  const load = async () => {
    try { const v = await api("GET", "/api/local-models"); paint(v); follow(v); } catch (error) { paint({ failed: error.message }); }
  };
  paint(null);
  load();   // не ждём: железо узнаётся до 20 с, остальные настройки уже на экране
  return card;
}
