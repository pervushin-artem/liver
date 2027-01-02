// Чужие слова об ошибке — в Telegram: одна строка, без секретов и без путей этого компьютера. Путь в кавычках
// заменяется многоточием; остался хоть один — строка не уходит вовсе (""), и зовущий говорит своими словами.
import { maskSecrets } from "./agent-status.mjs";

const QUOTED_PATH = /(["'«`])(?=[^"'»`]*[\\/])[^"'»`]*["'»`]/g;
const PATH = /\\|[A-Za-z]:\/|file:|(?:^|[\s("'«=:,])~?\/(?!\s|$)/;
const MAX_CHARS = 300;

/** Причина словами, годная для чата, или "". */
export function chatReason(text) {
  const line = String(text ?? "").split(/\r?\n/).find((part) => part.trim()) ?? "";
  const clean = maskSecrets(line).replace(QUOTED_PATH, "…").trim();
  return PATH.test(clean) ? "" : clean.slice(0, MAX_CHARS);
}
