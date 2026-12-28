// Исходник моста Codex для тестов, которые вырезают из него функции и исполняют их отдельно
// (импорт модуля целиком запустил бы мост). Общие куски — здесь: поменялась структура моста —
// правится одно место, а не каждый тест.
import { readFileSync } from "node:fs";

export const bridgeSource = readFileSync(new URL("../../codex-bridge/bridge.mjs", import.meta.url), "utf8").replaceAll("\r\n", "\n");

/** Текст моста от from до первого to после него; нет — ошибка с обоими маркерами. */
export function cutBridge(from, to) {
  const start = bridgeSource.indexOf(from);
  const end = start < 0 ? -1 : bridgeSource.indexOf(to, start);
  if (start < 0 || end <= start) throw new Error(`в bridge.mjs не найден блок «${from}» … «${to}» — тест устарел вместе с мостом`);
  return bridgeSource.slice(start, end);
}

/** Метка хода без номера в записи потока (вырезанным submitToCodex и initializeCodexThread). */
export const UNNUMBERED_TURN_DECL = bridgeSource.match(/^const UNNUMBERED_TURN = .*;$/m)?.[0] ?? "";

/**
 * Запросы к app-server: appServerError и rpc (отказ, когда app-server нет). Вырезанный код
 * зовёт rpc, а тест подставляет свой appServer.
 */
export const RPC_HELPERS = cutBridge("/** Ошибка app-server с видом для человека", "/**\n * app-server завершился сам");
