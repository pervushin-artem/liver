// Подмена функций node:fs в тесте: чужие модули берут её из того же встроенного модуля, поэтому
// видят подмену. Возвращается то, что вернул run; настоящая функция ставится на место всегда.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

/** run() с fs[name] = replace(настоящая). */
export function withFs(name, replace, run) {
  const original = fs[name];
  fs[name] = replace(original);
  syncBuiltinESMExports();
  try { return run(); } finally { fs[name] = original; syncBuiltinESMExports(); }
}

/** Сколько байт прочитали readSync и readFileSync, пока шёл run(). */
export function bytesRead(run) {
  let bytes = 0;
  const counted = (size) => (original) => (...args) => { const got = original(...args); bytes += size(got); return got; };
  withFs("readSync", counted((n) => n), () => withFs("readFileSync", counted((data) => Buffer.byteLength(data)), run));
  return bytes;
}
