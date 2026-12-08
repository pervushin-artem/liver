// Распознавание разлогина Codex — исполнением, на реальных текстах отказов.
//
// Функции достаются из bridge.mjs разбором исходника: импортировать модуль целиком
// нельзя — он при загрузке ПОДНИМАЕТ мост (нужен токен, сеть, Telegram). Проверяется
// код моста, а не его копия: правка шаблонов немедленно отражается здесь.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const source = await readFile(join(here, "..", "codex-bridge", "bridge.mjs"), "utf8");

const start = source.indexOf("const AUTH_FAILURE_PATTERNS");
const end = source.indexOf("// Отметить/снять разлогин");
if (start < 0 || end < 0) {
  console.error("в bridge.mjs не найден блок распознавания разлогина — тест устарел вместе с мостом");
  process.exit(1);
}
const { isAuthFailure } = await import(
  "data:text/javascript," +
    encodeURIComponent(
      source.slice(start, end) +
        "\nfunction formatError(error){return error instanceof Error?error.message:String(error);}" +
        "\nexport { isAuthFailure };"
    )
);

let failed = 0;
let passed = 0;
const check = (name, condition) => {
  if (condition) {
    passed++;
    console.log(`  OK   ${name}`);
  } else {
    failed++;
    console.log(`  ПРОВАЛ ${name}`);
  }
};

console.log("Разлогин распознаётся:");
// Дословный текст, который получил оператор 12.08.2026.
check(
  "отозванный refresh token",
  isAuthFailure(
    new Error(
      "Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again."
    )
  )
);
check("просьба залогиниться", isAuthFailure(new Error("Please run codex login")));
check("401 без текста", isAuthFailure(new Error("Request failed with status 401")));
check("невалидный ключ", isAuthFailure(new Error("Invalid API key provided")));
check("строка, а не Error", isAuthFailure("unauthorized"));

console.log("Обычные сбои разлогином НЕ считаются:");
// Иначе панель молча перестанет будить агента там, где пробуждение помогает.
check("лимит запросов", !isAuthFailure(new Error("429 Too Many Requests")));
check("перегрузка", !isAuthFailure(new Error("529 Overloaded, please retry")));
check("обрыв соединения", !isAuthFailure(new Error("socket hang up")));
check("таймаут инструмента", !isAuthFailure(new Error("Tool call timed out after 120s")));
check("ошибка sandbox", !isAuthFailure(new Error("sandbox denied write to C:\\Windows")));

console.log("");
if (failed > 0) {
  console.log(`ПРОВАЛЕНО: ${failed}, пройдено: ${passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);
