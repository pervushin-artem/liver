// Лицензии панели и программ, которые едут в установке (runtime/): Node.js, Git, Bun, ffmpeg.
// Настройки → «Обновления» → «Лицензии» показывают их тексты, как «О программе» у приложений.
// Установка из репозитория своих программ не имеет — там только лицензия панели.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const MAX_TEXT = 512 * 1024;

/** Что искать: название и пути-кандидаты относительно корня панели (первый найденный). */
export const NOTICE_FILES = [
  { name: "Liver", files: ["LICENSE"] },
  { name: "ffmpeg", files: ["runtime/NOTICE-ffmpeg.txt"] },
  { name: "Node.js", files: ["runtime/node/LICENSE", "runtime/node/LICENSE.txt"] },
  { name: "Git", files: ["runtime/git/LICENSE.txt", "runtime/git/mingw64/share/doc/git-doc/LICENSE.txt"] },
  { name: "Bun", files: ["runtime/bun/LICENSE", "runtime/bun/LICENSE.md"] },
];

/** [{name, text}] — только найденные; длинный текст обрезается. Не бросает. */
export function readNotices({ root = REPO, exists = existsSync, read = (p) => readFileSync(p, "utf8") } = {}) {
  const out = [];
  for (const { name, files } of NOTICE_FILES) {
    const file = files.map((f) => join(root, f)).find((f) => exists(f));
    if (!file) continue;
    try { out.push({ name, text: read(file).slice(0, MAX_TEXT) }); } catch { /* нечитаемый — пропускаем */ }
  }
  return out;
}
