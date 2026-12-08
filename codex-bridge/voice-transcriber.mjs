// Расшифровка голосовых на этом компьютере (transcribe_voice.py, faster-whisper). Одна для
// моста Codex и роутера чатов Claude: две копии разошлись бы. Лежит рядом с мостом, потому
// что мост бывает скопирован без console-core. Звук никуда не отправляется.

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { childEnv } from "./child-env.mjs";

export const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "transcribe_voice.py");
export const TIMEOUT_MS = 10 * 60 * 1000;
const LANGUAGE_RE = /^([a-z]{2,3}|auto)$/;

export function defaultPython(platform = process.platform) {
  return platform === "win32" ? "python" : "python3";
}

/**
 * Текст голосового. Не вышло (нет Python или faster-whisper, нет модели, тишина, таймаут) —
 * исключение с понятной причиной: вызывающий решает, что сказать агенту.
 */
export function transcribeVoice(path, { python = defaultPython(), script = SCRIPT, language = "ru", timeoutMs = TIMEOUT_MS, env = process.env } = {}) {
  const lang = LANGUAGE_RE.test(String(language)) ? String(language) : "auto";
  return new Promise((resolveText, reject) => {
    const child = spawn(python, [script, path, "--language", lang], {
      cwd: dirname(script), env: childEnv(env, { PYTHONUTF8: "1" }), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`расшифровка не уложилась в ${Math.round(timeoutMs / 60000)} мин`)); }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(error.code === "ENOENT" ? `не найден ${python}: для расшифровки нужен Python с faster-whisper` : error.message));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const last = stderr.trim().split(/\r?\n/).at(-1) ?? "";
        return reject(new Error(/No module named .faster_whisper/.test(stderr) ? "не установлен faster-whisper (pip install faster-whisper)" : last || `код выхода ${code}`));
      }
      try {
        const text = String(JSON.parse(stdout).text ?? "").trim();
        if (!text) throw new Error("речь не распознана");
        resolveText(text);
      } catch (error) {
        reject(new Error(error instanceof SyntaxError ? "непонятный ответ расшифровки" : error.message));
      }
    });
  });
}

/**
 * Что агент получает вместо голосового — одинаково у роутера чатов, моста Codex и плагина
 * общего режима. Агенту всегда видно, что это было голосовое, где лежит файл и что
 * расшифровка автоматическая: имя, число или слово могли распознаться неверно, и тогда
 * агент сам решает — переслушать файл другим способом или переспросить (принцип владельца:
 * панель помогает агенту, а не ограничивает его). Сбой расшифровки — не тупик: причина и
 * файл.
 */
export function voiceNote({ text = "", path = "", error = "" } = {}) {
  const file = path ? ` Файл: ${path}` : " Файл можно скачать download_attachment.";
  if (text) return `[голосовое сообщение — ниже расшифровка, сделанная на этом компьютере автоматически: в словах, именах и числах она может ошибаться. Если что-то неясно или важно, переслушай файл или уточни у отправителя.${file}]
${text}`;
  return `[голосовое сообщение — расшифровать не вышло${error ? ` (${error})` : ""}. Послушай его другим способом или попроси отправителя написать текстом.${file}]`;
}
