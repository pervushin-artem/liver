// Лицензии панели и программ, которые едут в установке (runtime/): Node.js, Git, Bun, ffmpeg, и
// распознавания голоса, которое панель ставит в папку данных: whisper.cpp и, если стоит сборка
// CUDA, соглашение NVIDIA (console-core/voice-runtime.mjs, voiceNotices).
// Настройки → «Обновления» → «Лицензии» показывают их тексты, как «О программе» у приложений.
// Установка из репозитория своих программ не имеет — там только лицензия панели и распознавания.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { voiceNotices } from "./voice-runtime.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
/** Длиннее текст на странице обрезается: сборка своих частей (tools/build-shell.mjs) такого не выпускает. */
export const MAX_TEXT = 1024 * 1024;

/** Что искать: название и пути-кандидаты относительно корня панели (первый найденный). */
export const NOTICE_FILES = [
  { name: "Liver", files: ["LICENSE"] },
  { name: "ffmpeg", files: ["runtime/NOTICE-ffmpeg.txt"] },
  { name: "Node.js", files: ["runtime/node/LICENSE", "runtime/node/LICENSE.txt"] },
  { name: "Git", files: ["runtime/git/LICENSE.txt", "runtime/git/mingw64/share/doc/git-doc/LICENSE.txt"] },
  { name: "Bun", files: ["runtime/bun/LICENSE", "runtime/bun/LICENSE.md"] },
];

/** [{name, text}] — только найденные; длинный текст обрезается. Не бросает. voice — лицензии распознавания (пути полные). */
export function readNotices({ root = REPO, exists = existsSync, read = (p) => readFileSync(p, "utf8"), voice = safeVoiceNotices } = {}) {
  const out = [];
  const entries = [...NOTICE_FILES.map(({ name, files }) => ({ name, files: files.map((f) => join(root, f)) })), ...voice()];
  for (const { name, files } of entries) {
    const file = files.find((f) => exists(f));
    if (!file) continue;
    try { out.push({ name, text: read(file).slice(0, MAX_TEXT) }); } catch { /* нечитаемый — пропускаем */ }
  }
  return out;
}

function safeVoiceNotices() { try { return voiceNotices(); } catch { return []; } }
