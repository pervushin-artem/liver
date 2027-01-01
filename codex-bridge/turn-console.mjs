// Ход Codex в консоли моста: потоковый вывод элемента (мысль, вывод команды) и строки о его начале и конце.

function statusMark(status) {
  return status === "completed" ? "✓" : status === "inProgress" ? "▶" : "·";
}

/** Строка о плане хода. */
export const planLine = (plan) => `[план] ${plan.map((item) => `${statusMark(item.status)} ${item.step}`).join(" | ")}`;

/** Строка о начатом элементе хода; null — сказать нечего. */
export function itemStartedLine(item) {
  if (item.type === "commandExecution") return `[команда] ${item.command}`;
  if (item.type === "fileChange") return "[файлы] Codex применяет изменения…";
  if (item.type === "mcpToolCall") return `[инструмент] ${item.server}.${item.tool}`;
  if (item.type === "webSearch") return `[поиск] ${item.query ?? "web"}`;
  if (item.type === "imageGeneration") return "[изображение] Генерация началась…";
  return null;
}

/** Строка о законченном элементе хода; null — сказать нечего. streamed — его текст уже шёл в консоль потоком. */
export function itemFinishedLine(item, { streamed = false } = {}) {
  if (item.type === "reasoning") return Array.isArray(item.summary) && item.summary.length && !streamed ? `[мысль] ${item.summary.join("\n")}` : null;
  if (item.type === "commandExecution") return `[команда] ${item.status}; exit=${item.exitCode ?? "—"}`;
  if (item.type === "fileChange") return `[файлы] ${item.status}: ${item.changes.map((change) => change.path).filter(Boolean).join(", ") || "изменения применены"}`;
  if (item.type === "mcpToolCall") return `[инструмент] ${item.server}.${item.tool}: ${item.status}`;
  if (item.type === "imageGeneration") return `[изображение] ${item.status}${item.savedPath ? `: ${item.savedPath}` : ""}`;
  return null;
}

/** Потоковый вывод. Зависимости — из объекта моста (bridge.mjs). */
export function createTurnConsole(bridge) {
  const { streamedItemsEver } = bridge;
  // Элементы, чей текст идёт в консоль прямо сейчас: строка ещё не закрыта.
  const streamItems = new Set();

  function streamConsole(itemId, label, delta, turnId) {
    if (!streamItems.has(itemId)) {
      endConsoleStream();
      streamItems.add(itemId);
      streamedItemsEver.add(itemId, turnId);
      process.stdout.write(`[${label}] `);
    }
    process.stdout.write(delta);
  }

  function endConsoleStream(itemId = null) {
    if (itemId) {
      if (streamItems.delete(itemId)) process.stdout.write("\n");
      return;
    }
    if (streamItems.size) process.stdout.write("\n");
    streamItems.clear();
  }

  return { endConsoleStream, streamConsole };
}
