// Запрос разрешения человеческими словами: что агент хочет сделать и почему спрашивает.
//
// Claude Code присылает имя инструмента, его описание (длинный английский текст для модели)
// и вход инструмента строкой JSON (бывает обрезан). Владелец — не программист: «Grep» и
// описание ripgrep ему ничего не говорят (04.12.2026). Здесь из имени и входа строится
// строка «найти текст «…» в папке …» и причина вопроса.
//
// Функция самодостаточна (без импортов и внешних имён): плагин Telegram получает её
// текстом (console-core/plugin-reply-patch.mjs), роутер чатов вызывает напрямую — одна
// копия логики. t(key, params) — переводчик с короткими ключами (do_read, why_outside…).
// dirs — папки агента (проект и папка данных): путь вне их — причина вопроса.
// clip(text, max) — обрезка для Telegram, clipText из console-core/telegram-text.mjs (в
// плагин — его вставкой): графема и пара суррогатов не режутся.

export function describePermission(toolName, inputPreview, dirs, t, clip) {
  const tool = String(toolName ?? "");
  const raw = String(inputPreview ?? "");
  let input = {};
  try { const parsed = JSON.parse(raw); if (parsed && typeof parsed === "object") input = parsed; }
  catch {
    // Обрезанный JSON: нужные поля — по одному.
    for (const key of ["command", "file_path", "notebook_path", "path", "pattern", "url", "query", "description"]) {
      const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(raw);
      if (m) { try { input[key] = JSON.parse(`"${m[1]}"`); } catch { input[key] = m[1]; } }
    }
  }
  const text = (v, n) => clip(String(v ?? "").replace(/\s+/g, " ").trim(), n);
  const path = input.file_path ?? input.notebook_path ?? input.path;
  const where = path ? text(path, 200) : t("here");
  const norm = (p) => String(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const absolute = (p) => /^([a-z]:[\\/]|[\\/])/i.test(String(p));
  const own = (dirs ?? []).filter(Boolean);
  const outside = typeof path === "string" && absolute(path)
    && !own.some((d) => { const a = norm(path), b = norm(d); return a === b || a.startsWith(`${b}/`); });

  let action;
  let why = "why_rules";
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (tool === "Bash" || tool === "PowerShell") { action = t("do_command", { command: text(input.command, 300) }); why = "why_command"; }
  else if (tool === "Read") action = t("do_read", { path: where });
  else if (tool === "Write") { action = t("do_write", { path: where }); why = "why_edit"; }
  else if (tool === "Edit" || tool === "MultiEdit" || tool === "NotebookEdit") { action = t("do_edit", { path: where }); why = "why_edit"; }
  else if (tool === "Grep") action = t("do_grep", { pattern: text(input.pattern, 120), path: where });
  else if (tool === "Glob") action = t("do_glob", { pattern: text(input.pattern, 120), path: where });
  else if (tool === "WebFetch") { action = t("do_fetch", { url: text(input.url, 200) }); why = "why_network"; }
  else if (tool === "WebSearch") { action = t("do_search", { query: text(input.query, 200) }); why = "why_network"; }
  else if (tool === "Agent" || tool === "Task") action = t("do_agent", { desc: text(input.description, 200) });
  else if (mcp) action = t("do_mcp", { tool: mcp[2], server: mcp[1].replace(/^plugin_[^_]+_/, "") });
  else action = t("do_other", { tool });
  if (outside) why = "why_outside";
  const reason = t(why, { path: where, dir: own.map((d) => text(d, 120)).join(", ") || "—" });
  return { action, reason };
}
