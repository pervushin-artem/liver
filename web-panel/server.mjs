// Веб-панель управления реестром агентов: http://127.0.0.1:<порт>.
//
// Безопасность — главное требование, а не украшение: через этот сервер
// заводят агентов с полными правами на машине и вписывают токены ботов.
//
// - Слушаем ТОЛЬКО 127.0.0.1. Заголовок Host сверяется с ним же: иначе страница
//   постороннего сайта, перепривязавшая своё имя на 127.0.0.1 (DNS rebinding),
//   получила бы доступ к API.
// - Вход — одноразовым кодом из ссылки, которую выдаёт open.mjs. Код получают
//   по секрету из %AGENT_CONSOLE_HOME%\web-panel.json (файл в профиле
//   пользователя), действует 60 секунд и один раз. Сам секрет по проводу НЕ
//   передаётся ни в одну сторону — только подписи HMAC (см. auth.mjs): иначе
//   процесс, занявший порт раньше панели, получил бы его. После входа — cookie
//   сессии HttpOnly + SameSite=Strict.
// - Cookie НЕ разделяются по портам (RFC 6265, §8.5): браузер отдаёт ac_session
//   любому серверу на 127.0.0.1 — dev-серверу агента, чужому процессу. Поэтому
//   cookie одной мало: КАЖДЫЙ запрос к API (и чтение тоже) несёт X-CSRF-Token,
//   а токен живёт только в sessionStorage страницы, который по портам разделён.
//   Страница получает его во фрагменте адреса после входа (#k=…): фрагмент не
//   уходит ни на сервер, ни в Referer. Выдавать токен по одной cookie нельзя —
//   так было до ревью, и украденная cookie давала полный доступ.
// - Изменяющие запросы вдобавок требуют Origin, равный адресу панели.
// - Значение токена бота сервер не отдаёт никогда: только «задан / не задан».
// - Никаких внешних CDN: все файлы интерфейса — из web-panel/public.
//
// Этот файл — корень сборки: createPanel собирает модули server-*.mjs (карта —
// docs/АРХИТЕКТУРА.md, «Код веб-сервера»), startServer слушает порт.

import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { ensureSupervisor, openCodexTokenAsync } from "../console-core/index.mjs";
import { createAccounts } from "../console-core/accounts.mjs";
import { applyUpdate, checkForUpdate } from "../console-core/update.mjs";
import { cleanPartial, ensureVoice, ensureVoiceGpu, installVoice, readParts, removeVoice, voiceStatus, voiceTarget } from "../console-core/voice-runtime.mjs";
import { setCudaWanted, voiceDevice } from "../console-core/voice-gpu.mjs";
import { detectHardware } from "../console-core/hardware.mjs";
import { accelerationView, disableModelServer, installAcceleration, installLocalModel, installNeeds, localModelsStatus, readCatalog, recommend, removeLocalModel, useExternalModel } from "../console-core/model-install.mjs";
import { findExternalModels } from "../console-core/model-import.mjs";
import { ensureModelServer } from "../console-core/model-server/ensure.mjs";
import { PROBE_TIMEOUT_MS, controlRequest, modelServerStatus, readModelServer, stopModelServer } from "../console-core/model-server/index.mjs";
import { hasDeepseekKey, removeDeepseekKey, writeDeepseekKey } from "../console-core/deepseek.mjs";
import { availableLanguages, loadMessages } from "../console-core/i18n.mjs";
import { currentCodeStamp } from "../console-core/agent-code.mjs";
import { ensureDaemon } from "../console-core/timers-cli.mjs";
import { ensureWindowShell, windowShellStatus } from "../console-core/window-shell.mjs";
import { readAssets, watchCode } from "./build-stamp.mjs";
import { peerIsSameUser } from "../console-core/platform/peer-owner.mjs";
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке
import { unfinishedMove, unfinishedMoveError } from "../console-core/move-pending.mjs";
import { isMain } from "../console-core/platform/is-main.mjs";

import { createContext } from "./server-context.mjs";
import { createSessions } from "./server-sessions.mjs";
import { createStatic } from "./server-static.mjs";
import { createHandler } from "./server-handle.mjs";
import { createGuard } from "./server-guard.mjs";
import { createTimers } from "./server-timers.mjs";
import { createStateViews } from "./server-state.mjs";
import { createAgents } from "./server-agents.mjs";
import { createAgentViews } from "./server-agent-views.mjs";
import { createAccountRoutes } from "./server-accounts.mjs";
import { createVoice } from "./server-voice.mjs";
import { createLocalModels } from "./server-local-models.mjs";
import { createDeepseek } from "./server-deepseek.mjs";
import { createUpdate, restartPanelProcess } from "./server-update.mjs";
import { createLifecycle } from "./server-lifecycle.mjs";
import { createDisk, defaultProjectsMove } from "./server-disk.mjs";
import { createTerminalRoutes, defaultTerminals } from "./server-terminals.mjs";
import { createMemory } from "./server-memory.mjs";
import { createElevation } from "./server-elevation.mjs";
import { createWindowShell } from "./server-window.mjs";

// Тестам и другим модулям — прежние имена отсюда.
export { handlerFailure } from "./server-errors.mjs";
export { MAX_LOGIN_CODES } from "./server-sessions.mjs";
export { qrSvg } from "./server-guard.mjs";
export { computerForPage } from "./server-state.mjs";
export { timerGivesWork, timerPreview, timerViews } from "./server-timers.mjs";
export { widensAgent, widensProject } from "./server-agents.mjs";

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "public");

export function createPanel({ env = process.env, secret, port: expectedPort = null, stopMarkDir = undefined, startSupervisor = ensureSupervisor, resultWaitMs = 2500, clock = () => Date.now(),
  accounts = createAccounts({ env }), fetchImpl = globalThis.fetch,
  updater = { check: checkForUpdate, apply: applyUpdate }, restartAfterUpdate = restartPanelProcess,
  voice = {
    status: voiceStatus, install: installVoice, ensure: ensureVoice, remove: removeVoice, parts: readParts, target: voiceTarget, clean: cleanPartial,
    gpu: ensureVoiceGpu, device: voiceDevice, cuda: setCudaWanted,
  },
  localModels = {
    catalog: readCatalog, recommend, status: localModelsStatus, install: installLocalModel, remove: removeLocalModel,
    external: findExternalModels, detect: detectHardware, server: modelServerStatus, needs: installNeeds, disable: disableModelServer,
    accelerate: installAcceleration, acceleration: accelerationView, useExternal: useExternalModel,
  },
  deepseekRoutes = {
    hasKey: hasDeepseekKey, writeKey: writeDeepseekKey, removeKey: removeDeepseekKey,
    alive: (e) => readModelServer(e).alive, ensure: (e) => ensureModelServer(e), reload: (e) => controlRequest(e, "reload"),
    stop: (e) => stopModelServer(e), check: (e) => controlRequest(e, "deepseek-check", {}, { timeoutMs: 30_000 }),
  },
  // «Тестовый вопрос» модели агента — через сервер моделей (control probe, model-server/daemon-probe.mjs).
  probeModel = (e, body) => controlRequest(e, "probe", body, { timeoutMs: PROBE_TIMEOUT_MS + 30_000 }),
  platform = process.platform,
  startProjectsMove = defaultProjectsMove(env),
  exitProcess = () => setTimeout(() => process.exit(0), 300), samePeer = peerIsSameUser,
  publicDir = PUBLIC_DIR, codeChanged = null, terminals = defaultTerminals(env), killProcess = (pid) => process.kill(pid),
  openToken = openCodexTokenAsync, logError = null, elevation = undefined, memory = {},
  windowShell = { ensure: (options) => ensureWindowShell({ env, ...options }), status: () => windowShellStatus() } } = {}) {
  if (!secret) throw new Error("panel secret is required");
  // Страница и все словари — той же версии, что и этот сервер (build-stamp.mjs).
  const assets = readAssets(publicDir);
  for (const { id } of availableLanguages()) loadMessages(id);
  const ctx = createContext({ env, clock, platform, logError });
  // Общее изменяемое: порт, на котором слушает сервер (setPort).
  const runtime = { boundPort: expectedPort };

  // Модули зовут друг друга при вызове; стрелка ищет модуль, собранный ниже неё.
  const guard = createGuard(ctx, { state: (session) => views.state(session) });
  const { requireElevation, elevateIfEnrolled, requireInstructing } = guard;
  const timers = createTimers(ctx, { requireInstructing });
  const views = createStateViews(ctx, {
    codeChanged: codeChanged ?? watchCode({ onProblem: (error) => ctx.failed("code check", String(error?.message ?? error)) }),
    guardInfo: guard.guardInfo, timersOrError: timers.timersOrError, localModels, deepseekRoutes, stopMarkDir, startSupervisor, resultWaitMs,
  });
  const update = createUpdate(ctx, { updater, restartAfterUpdate, partJobs: () => [speech.forUpdate, windowJobs.forUpdate] });
  const speech = createVoice(ctx, { voice, updating: update.isUpdating });
  const windowJobs = createWindowShell(ctx, { windowShell, updating: update.isUpdating });
  const deepseek = createDeepseek(ctx, { deepseekRoutes, localModels, elevateIfEnrolled });
  const accountRoutes = createAccountRoutes(ctx, { accounts, fetchImpl, openToken });

  // Таблица маршрутов /api/* — по порядку модулей; первый подошедший маршрут отвечает.
  const routes = [
    ...createDisk(ctx, { startProjectsMove }).routes,
    ...createLifecycle(ctx, { runtime, terminals, killProcess, exitProcess, stopMarkDir, restartOnce: update.restartOnce }).routes,
    ...speech.routes,
    ...createLocalModels(ctx, { localModels }).routes,
    ...deepseek.routes,
    ...update.routes,
    ...createTerminalRoutes(ctx, { terminals, requireInstructing }).routes,
    ...windowJobs.routes,
    ...createElevation(ctx, { elevateIfEnrolled, restartOnce: update.restartOnce, elevation }).routes,
    ...views.routes,
    ...createAgentViews(ctx, { fleet: views.fleet, ownerUserIdOf: guard.ownerUserIdOf }).routes,
    ...createMemory(ctx, memory).routes,
    ...guard.routes,
    ...createAgents(ctx, { state: views.state, requireElevation, elevateIfEnrolled, requireInstructing, deepseekRevoke: deepseek.deepseekRevoke, probeModel }).routes,
    ...timers.routes,
    ...accountRoutes.routes,
  ];

  const staticFiles = createStatic({ env, tr: ctx.tr, assets });
  const sessions = createSessions({ tr: ctx.tr, secret, clock, samePeer, runtime, sendSignin: staticFiles.sendSignin });
  const handle = createHandler({ env, tr: ctx.tr, failed: ctx.failed, routes, sessions, staticFiles, terminals });

  return {
    handle,
    startAutoUpdate: update.startAutoUpdate,
    startVoiceAuto: speech.startVoiceAuto,
    startClaudePrepare: accountRoutes.startClaudePrepare,
    startFfmpegEnsure: speech.startFfmpegEnsure,
    startWindowShell: windowJobs.start,
    setPort(port) { runtime.boundPort = port; },
  };
}

/** Запуск: node web-panel/server.mjs (обычно его поднимает open.mjs). */
export async function startServer({ env = process.env, port = 0, secret, ...options } = {}) {
  const panel = createPanel({ env, secret, port, ...options });
  const server = createServer((req, res) => { panel.handle(req, res); });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  panel.setPort(server.address().port);
  return { server, panel, port: server.address().port };
}

if (isMain(import.meta.url)) {
  // Первым: чтение настроек создаёт файл, а папки ещё не на местах (console-core/move-pending.mjs).
  if (unfinishedMove()) { console.error(unfinishedMoveError().message); process.exit(1); }
  const { readPanelSettings } = await import("./settings.mjs");
  const settings = readPanelSettings(process.env, { create: true });
  const { port, panel } = await startServer({ env: process.env, port: settings.port, secret: settings.secret });
  console.log(`web panel: http://127.0.0.1:${port}`);
  panel.startAutoUpdate();
  // Доставка недостающего (голос, Claude Code, ffmpeg, программа окна) — у настоящей панели. Под проверками
  // (node --test, AGENT_CONSOLE_TEST) сервер не качает сотни мегабайт и не ставит Claude в чужой профиль.
  if (!process.env.NODE_TEST_CONTEXT && process.env.AGENT_CONSOLE_TEST !== "1") {
    panel.startVoiceAuto();
    panel.startClaudePrepare();
    panel.startFfmpegEnsure();
    panel.startWindowShell();
  }
  // Планировщик таймеров живёт отдельным процессом и переживает и эту панель, и
  // консольную; здесь его поднимают, если он не запущен, и меняют, если он с кодом прежней версии:
  // отметка о коде — сначала, чтобы после перезапуска на новую версию не ждать службу.
  try { currentCodeStamp({ env: process.env }); ensureDaemon(process.env); } catch (error) { console.error(`timers: scheduler not started: ${error.message}`); }
  // Библиотеки консолей агентов (Windows): версии, что на диске, — в фоне, сервер не ждёт.
  // Нет их — супервизор откроет агента вкладкой Windows Terminal, как раньше.
  import("../console-host/runtime.mjs").then(({ ensureRuntime }) => ensureRuntime({ env: process.env }))
    .catch((error) => console.error(`consoles: libraries not installed: ${error.message}`));
}
