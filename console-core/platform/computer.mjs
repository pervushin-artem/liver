// Управление компьютером по системам (claude-router/computer-platform.mjs — драйверы):
// чем система управляется и как владелец видит работу агента. Только чистые функции
// (tests/test-platform-system.mjs).

/**
 * Чем управляется компьютер: "computer-win" — помощник PowerShell computer-win.ps1 (Windows), "cliclick" —
 * macOS, "xdotool" — Linux (X11) и всё остальное.
 */
export function computerDriverKind(platform = process.platform) {
  if (platform === "win32") return "computer-win";
  return platform === "darwin" ? "cliclick" : "xdotool";
}

/**
 * Перехватывает ли помощник настоящие мышь и клавиатуру владельца, пока работает агент:
 * Windows (низкоуровневые хуки). На macOS и Linux ввод владельца не закрыт — его ловит сверка.
 */
export function blocksOwnerInput(platform = process.platform) {
  return computerDriverKind(platform) === "computer-win";
}

/** Сдвиг мыши без курсора (computer_move_by) игры могут не видеть: macOS. */
export function gamesMayMissRelativeMouse(platform = process.platform) {
  return computerDriverKind(platform) === "cliclick";
}
