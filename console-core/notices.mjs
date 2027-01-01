// Лицензии панели и программ, которые едут в установке (runtime/): своей оболочки окна, Node.js, Git, Bun, ffmpeg, и
// распознавания голоса, которое панель ставит в папку данных: whisper.cpp и, если стоит сборка
// CUDA, соглашение NVIDIA (console-core/voice-runtime.mjs, voiceNotices).
// Настройки → «Обновления» → «Лицензии» показывают их тексты, как «О программе» у приложений.
// Установка из репозитория чужих программ не имеет — там лицензии панели, программы окна и распознавания.
// На Windows — ещё условия Microsoft WebView2: его ставит Liver, если в системе его нет.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { webviewByInstaller } from "./platform/webview2.mjs";
import { packageParts } from "./runtime-parts.mjs";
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

/** Тексты программы окна — в папке её номера (console-core/window-shell.mjs). */
const windowNotice = (root) => ({ name: "Liver window", files: [join(root, "runtime", "shell", packageParts().shell.version, "NOTICE-shell.txt")] });

const webviewNotice = (root) => ({ name: "Microsoft WebView2", files: [join(root, "install", "package", "licenses", "webview2.txt")] });

/** [{name, text}] — только найденные; длинный текст обрезается. Не бросает. voice — лицензии распознавания (пути полные). */
export function readNotices({ root = REPO, exists = existsSync, read = (p) => readFileSync(p, "utf8"), voice = safeVoiceNotices, platform = process.platform } = {}) {
  const out = [];
  const entries = [...NOTICE_FILES.map(({ name, files }) => ({ name, files: files.map((f) => join(root, f)) })), windowNotice(root), ...(webviewByInstaller(platform) ? [webviewNotice(root)] : []), ...voice()];
  for (const { name, files } of entries) {
    const file = files.find((f) => exists(f));
    if (!file) continue;
    try { out.push({ name, text: read(file).slice(0, MAX_TEXT) }); } catch { /* нечитаемый — пропускаем */ }
  }
  return out;
}

function safeVoiceNotices() { try { return voiceNotices(); } catch { return []; } }
