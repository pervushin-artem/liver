// Распознавание голоса в веб-панели (console-core/voice-runtime.mjs): установка в фоне с
// ходом, CUDA, удаление, доставка при запуске с повтором; ffmpeg из установщика.

import { HttpError } from "./server-errors.mjs";

const bundledFfmpeg = async () => (await import("../console-core/runtime-parts.mjs")).ensureBundledFfmpeg();

/** voice, ffmpeg, later — подмены; updating() — идёт ли обновление панели (server-update.mjs). */
export function createVoice({ env, tr, failed }, { voice, updating, ffmpeg = bundledFfmpeg, later = setTimeout }) {
  // Распознавание голоса (console-core/voice-runtime.mjs): часть установки панели. Запуск сам
  // доводит его до voice-parts.json — из файлов установщика, иначе из сети; не вышло (нет сети) —
  // повтор через VOICE_RETRY_MS. Кнопка в настройках — переустановить или вернуть убранное.
  // Страница спрашивает ход. Одна установка за раз; обрыв прошлой — стирается при старте.
  const VOICE_RETRY_MS = 10 * 60_000;
  let voiceJob = null;
  let voiceRetry = null;
  let voicePending = null;   // идущая установка: обновление ждёт её, чтобы не ставить в ту же папку вдвоём
  let voiceAutoOn = false;   // повтор при запуске включён (настоящий сервер, не проверка)
  try { voice.clean({ env }); } catch { /* папки ещё нет */ }
  function voiceView() {
    const status = voice.status({ env });
    let available = false;
    try { available = Boolean(voice.parts().engine?.targets?.[voice.target()]); } catch { available = false; }
    // Видеокарта или процессор и почему (console-core/voice-gpu.mjs) — только по отметкам, без опроса железа.
    let device = null;
    if (status.state === "installed") { try { device = voice.device?.({ env }) ?? null; } catch { device = null; } }
    return {
      state: status.state, removed: status.removed === true, version: status.version ?? null, model: status.modelName ?? null, installedAt: status.installedAt ?? null,
      available, target: voice.target(), job: voiceJob, device,
    };
  }
  function voiceJobRun(action, { auto = false } = {}) {
    voiceJob = { running: true, auto, step: "engine", done: 0, total: 0, error: null };
    const onProgress = (p) => { voiceJob = { ...voiceJob, ...p }; };
    voicePending = action(onProgress)
      .then((result) => { voiceJob = result?.skipped ? null : { running: false, auto, step: "done", done: 1, total: 1, error: null }; return true; })
      .catch((error) => { voiceJob = { running: false, auto, step: "failed", done: 0, total: 0, error: error?.key ? tr(error.key, error.params) : String(error?.message ?? error) }; return false; });
    return voicePending;
  }
  function startVoiceInstall() {
    if (voiceJob?.running || updating()) throw new HttpError(409, tr("voice.error.running"));
    clearTimeout(voiceRetry);
    // «Поставить заново» решает и о видеокарте заново (новая видеокарта, драйвер, сбой).
    voiceJobRun(async (onProgress) => {
      const status = await voice.install({ env, onProgress });
      await voice.gpu?.({ env, onProgress, force: true });
      return status;
    });
    return voiceView();
  }
  /** Включить или убрать CUDA (NVIDIA, сотни МБ): решение о видеокарте — заново; CUDA не прошла пробу — Vulkan, не скачалась — прежняя сборка. */
  function startVoiceCuda(body) {
    if (typeof body?.on !== "boolean") throw new HttpError(400, tr("voice.error.bad_request"));
    if (voiceJob?.running || updating()) throw new HttpError(409, tr("voice.error.running"));
    if (voice.status({ env }).state !== "installed" || !voice.cuda || !voice.gpu) throw new HttpError(409, tr("voice.error.not_installed"));
    voice.cuda(voice.status({ env }).dir, body.on);
    voiceJobRun((onProgress) => voice.gpu({ env, onProgress, force: true }));
    return voiceView();
  }

  // ffmpeg из установщика (console-core/runtime-parts.mjs): у поставленного до того, как он появился
  // в установщике, его нет — доставляем при запуске. Не вышло — причина в журнал и повтор: через час, дальше
  // вдвое реже, до раза в сутки — архив большой, а диск или антивирус сами проходят не скоро.
  const FFMPEG_RETRY_MS = 3600_000;
  const FFMPEG_RETRY_MAX_MS = 24 * 3600_000;
  async function startFfmpegEnsure(retryMs = FFMPEG_RETRY_MS) {
    let problem = null;
    try {
      const result = await ffmpeg();
      if (result?.skipped === "failed") problem = result.error;
    } catch (error) { problem = error?.message ?? error; }
    if (problem === null) return;
    failed("ffmpeg", String(problem));
    later(() => startFfmpegEnsure(Math.min(retryMs * 2, FFMPEG_RETRY_MAX_MS)), retryMs)?.unref?.();
  }

  /** При запуске панели: поставить недостающее; не вышло — повторять, пока не встанет. */
  function startVoiceAuto() {
    voiceAutoOn = true;
    clearTimeout(voiceRetry);
    if (voiceJob?.running) return;
    if (updating()) { voiceRetry = setTimeout(startVoiceAuto, VOICE_RETRY_MS); voiceRetry.unref?.(); return; }
    voiceJobRun((onProgress) => voice.ensure({ env, onProgress }), { auto: true }).then((ok) => {
      if (!ok) { voiceRetry = setTimeout(startVoiceAuto, VOICE_RETRY_MS); voiceRetry.unref?.(); }
    });
  }

  // Для обновления панели (server-update.mjs): оно ставит части новой версии в ту же папку.
  const forUpdate = {
    /** Снять повтор доставки; идущая установка — промис её конца, иначе null. */
    hold() { clearTimeout(voiceRetry); return voiceJob?.running ? voicePending : null; },
    /** Обновление не встало — распознавание повторяется, как прежде (если повтор был запущен при старте). */
    resume() { if (voiceAutoOn) startVoiceAuto(); },
  };

  const routes = [
    ["GET", /^\/api\/voice$/, () => voiceView()],
    ["POST", /^\/api\/voice\/install$/, () => startVoiceInstall()],
    ["POST", /^\/api\/voice\/cuda$/, (body) => startVoiceCuda(body)],
    ["POST", /^\/api\/voice\/remove$/, () => {
      if (voiceJob?.running || updating()) throw new HttpError(409, tr("voice.error.running"));
      clearTimeout(voiceRetry);
      voice.remove({ env }); voiceJob = null; return voiceView();
    }],
  ];

  return { startVoiceAuto, startFfmpegEnsure, forUpdate, routes };
}
