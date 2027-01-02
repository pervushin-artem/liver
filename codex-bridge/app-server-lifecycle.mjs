// Подъём app-server и его перезапуск после сбоя (app-server-restart.mjs), проверка изоляции на старте, шлюз агента на локальной модели (local-model.mjs), запрос rpc к поднятому.
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PROJECT_READONLY_DIRS } from "../console-core/isolation.mjs";
import { codexUsesWindowsSandbox } from "../console-core/platform/codex-binary.mjs";
import { late } from "../console-core/wiring.mjs";
import { appServerError } from "./app-server-client.mjs";
import { say, tr } from "./bridge-texts.mjs";
import { formatError } from "./bridge-util.mjs";
import { SHARED_SLOT } from "./chat-slots.mjs";
import { commandEnvArgs } from "./child-env.mjs";
import { PERMISSION_PROFILE_ID, appServerPermissionArgs, checkIsolation, issueText } from "./sandbox-profile.mjs";
import { checkWriteLimits } from "./state-safety.mjs";
import { stopTurnTimers } from "./turn-context.mjs";
import { writeTurnOrigin } from "./turn-origin.mjs";

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createAppServerLifecycle(bridge) {
  const {
    AppServerClient, chatStatus, codexExecutable, engineCaps, extraWritableRoots,
    finalizationTasks, imagesDir, inboxDir, local, localAgentId, localModel, localServer, model,
    networkAccess, outboxDir, perChat, permissions, restart, restartPlan, runtime, sandbox,
    slimProfile, slots, state, stateDir, streamedItemsEver, workspace,
  } = bridge;
  const {
    anyActiveTurn, handleCodexNotification, helpersGone, initializeCodexThread, loginReread, ownerChat, pumpInputs,
    reportTrouble, runLifecycleTransition, saveState, sendText, slotNotSaved, stateNotSaved,
  } = late(bridge, "мост Codex");

  // Изоляция проверяется исполнением на каждом старте (см. checkIsolation): запрет,
  // которого нет на деле, не должен выглядеть включённым. Провал — мост не стартует,
  // а причина остаётся в launch.log и в state.isolation для панели. client — поднимающийся
  // app-server: ходам он ещё не виден, проверка идёт его собственными запросами.
  async function checkIsolationOrStop(client) {
    // Агент на локальной модели проверяется всегда: без профиля (Windows, песочница без
    // elevated) — песочницей хода, той же, что получат его команды.
    if (!permissions && !localModel) {
      state.isolation = null;
      return;
    }
    const request = (method, params) => client.request(method, params);
    const existingPaths = new Set((permissions?.filesystem ?? []).map(([path]) => path).filter((path) => path !== ":root" && existsSync(path)));
    const result = permissions
      ? await checkIsolation({ request, permissions, workspace, existingPaths })
      : { ok: true, checked: 0, issues: [] };
    result.issues.push(...await checkWriteLimits({
      request, workspace,
      protectedDirs: [stateDir, inboxDir, imagesDir, dirname(stateDir), ...PROJECT_READONLY_DIRS.map((name) => join(workspace, name)), ...localProtectedDirs()],
      writableDir: sandbox === "read-only" ? "" : outboxDir,
      sandboxPolicy: permissions ? null : buildSandboxPolicy(),
    }));
    result.ok = result.issues.length === 0;
    result.problems = result.issues.map((item) => issueText(item));
    // problems — по-русски (журнал, прежние читатели), issues — ключи для панели на её языке.
    state.isolation = { at: new Date().toISOString(), ok: result.ok, checked: result.checked, problems: result.problems, issues: result.issues };
    await saveState();
    if (!result.ok) {
      await client.stop().catch(() => {}); // уборка: процесс мог уже завершиться сам
      const error = new Error(`изоляция проекта не подтвердилась — агент не запущен: ${result.problems.join("; ")}`);
      error.isolation = true;
      throw error;
    }
    console.log(permissions
      ? `[изоляция] профиль ${PERMISSION_PROFILE_ID}: проверено запретов ${result.checked}, рабочая папка доступна.`
      : "[изоляция] песочница хода: запись в служебные папки, движок и модели закрыта, outbox доступен.");
  }

  /** Аргументы `codex app-server`: окружение команд, профиль изоляции, у local — провайдер. */
  function appServerArgs(extra = []) {
    return [
      ...commandEnvArgs({ network: permissions ? permissions.network === true : networkAccess || sandbox === "danger-full-access" }),
      ...appServerPermissionArgs(permissions),
      ...extra,
    ];
  }

  // --- агент на локальной модели (local-model.mjs) ---------------------------------------------

  /** Папки, запись в которые агенту на локальной модели проверяется отдельно: движок, веса (и
   *  папка уже скачанной модели Ollama или LM Studio), сервер моделей, свой CODEX_HOME. Нет на
   *  диске — проверять нечего. */
  function localProtectedDirs() {
    if (!localModel) return [];
    const config = localServer.readConfig();
    return [localServer.modelServerDir(), localServer.enginesRoot(), localServer.modelsRoot(process.env, config), ...(config?.modelPath ? [dirname(config.modelPath)] : []), localModel.localCodexHome(stateDir)]
      .filter((dir, i, all) => existsSync(dir) && all.indexOf(dir) === i);
  }

  /** Папки, которые агенту можно писать (кроме outbox): по профилю или workspace-write. */
  function writableDirs() {
    const dirs = permissions
      ? permissions.filesystem.filter(([path, mode]) => mode === "write" && path !== ":root").map(([path]) => resolve(path))
      : [workspace, ...extraWritableRoots];
    return [...new Set([resolve(workspace), ...dirs])].filter((dir) => dir !== resolve(outboxDir));
  }

  /** Отказ «локальная модель недоступна»: текст — на языке панели, мост не падает. */
  function localOffError(reason) {
    return localNoticeError(`codex.local.off.${reason}`);
  }

  /** Отказ со своим текстом для человека (ключ словаря, на языке панели): errorForOwner помечает его как служебный (serviceText). */
  function localNoticeError(key) {
    const error = new Error(tr(key));
    error.localNotice = true;
    return error;
  }

  /**
   * Шлюз готов и app-server смотрит в него: сервер выключен — отказ; порт сменился (демон
   * перезапустился на другом) или ключ отозван — app-server заново, с прежним разговором.
   * Перезапуск посреди хода оборвал бы его: в «сессии на чат» ходы других чатов идут, пока этот
   * чат готовится, — тогда app-server не трогается и ответ null: сообщение ждёт в очереди, а
   * перезапуск — конца последнего хода (turn/completed запускает очередь).
   * Подъёмы — по одному (exclusiveBackend): второй вызов ждёт первый и видит уже поднятый.
   */
  function ensureLocalBackend() {
    return exclusiveBackend(ensureLocalBackendNow);
  }

  async function ensureLocalBackendNow() {
    // Остановка уже прошла ожидание подъёма (requestShutdown): новый процесс пережил бы мост.
    if (runtime.stopping) throw appServerError("stopped", "мост останавливается — app-server не поднимается");
    const gateway = localModel.readLocalGateway(process.env, engineCaps.id);
    const mark = gateway.ok ? null : gateway.reason;
    if (!state.localModels || state.localModels.ok !== gateway.ok || (state.localModels.reason ?? null) !== mark) {
      state.localModels = { ...state.localModels, at: new Date().toISOString(), ok: gateway.ok, reason: mark };
      await saveState().catch(stateNotSaved);
    }
    if (!gateway.ok) throw localOffError(gateway.reason);
    if (runtime.appServer && local.port === gateway.port && !local.keyStale) { local.gateway = gateway; return gateway; }
    if (runtime.appServer && anyActiveTurn()) {
      if (!local.restartWaiting) console.log(`[модель] шлюз ${local.port === gateway.port ? "тот же, ключ новый" : `переехал на порт ${gateway.port}`} — app-server заново после идущих ходов (${slots.active().length})`);
      local.restartWaiting = true;
      return null;
    }
    local.restartWaiting = false;
    if (runtime.appServer) {
      console.log(`[модель] шлюз ${local.port === gateway.port ? "тот же, ключ новый" : `переехал на порт ${gateway.port}`} — app-server заново`);
      const previous = runtime.appServer;
      runtime.appServer = null;
      await previous.stop().catch(() => {});
    }
    if (!local.key || local.keyStale) {
      try { local.key = await localServer.issueAgentKey(localAgentId, process.env, engineCaps.id); } catch (error) {
        if (["not_running", "deepseek_disabled", "deepseek_consent"].includes(error?.kind)) throw localOffError(error.kind);
        throw error;
      }
      local.keyStale = false;
    }
    const codexHome = localModel.localCodexHome(stateDir);
    // Windows без elevated: несуществующую .codex песочница создала бы открытой (local-model.mjs).
    if (codexUsesWindowsSandbox() && engineCaps.windowsSandbox === "unelevated") {
      for (const path of localModel.ensureCodexDirs(writableDirs())) console.log(`[изоляция] создана пустая ${path}: иначе песочница открыла бы её на запись`);
    }
    // Короткий базовый промпт — только урезанной сборке; DeepSeek получает промпт Codex целиком.
    const instructionsFile = slimProfile ? localModel.writeLocalBaseInstructions(codexHome) : null;
    if (!slimProfile) mkdirSync(codexHome, { recursive: true });
    const client = newAppServerClient(
      appServerArgs(localModel.localAppServerArgs({ port: gateway.port, contextWindow: gateway.contextWindow, instructionsFile, engine: engineCaps.id, profile: engineCaps.toolProfile })),
      { extraEnv: localModel.localAppServerEnv({ codexHome, key: local.key }) });
    try {
      await client.start();
      // Модель хода (turnModel) и порт — уже этого шлюза: по ним потоки ниже и начнутся.
      local.port = gateway.port;
      local.gateway = gateway;
      await checkIsolationOrStop(client);
      // Общий режим — поток сразу (запросами поднимающегося); «сессия на чат» — потоки
      // продолжатся перед своим ходом.
      if (perChat) for (const slot of slots.all()) slots.unload(slot);
      else for (const slot of slots.all().length ? slots.all() : [slots.ensure(SHARED_SLOT)]) await initializeCodexThread(slot, clientRequest(client));
      publishBackend(client);
    } catch (error) {
      // Не поднялся — не считать его живым: следующий подъём начнётся с чистого листа.
      local.port = null;
      await client.stop().catch(() => {}); // уборка: процесс мог уже завершиться сам
      throw error;
    }
    console.log(`[модель] ${gateway.modelId || model} через шлюз 127.0.0.1:${gateway.port}${gateway.backend ? ` (${gateway.backend})` : ""}`);
    return gateway;
  }

  /** Поднять app-server Codex и проверить изоляцию. Потоки слотов продолжатся перед своим ходом. */
  function startCodexBackend() {
    return exclusiveBackend(async () => {
      // Остановка уже прошла ожидание подъёма (requestShutdown): новый процесс пережил бы мост.
      if (runtime.stopping) throw appServerError("stopped", "мост останавливается — app-server не поднимается");
      const client = newAppServerClient(appServerArgs());
      try {
        await client.start();
        await checkIsolationOrStop(client);
        publishBackend(client);
      } catch (error) {
        // Уборка: процесс мог уже завершиться сам — тогда снимать нечего.
        await client.stop().catch(() => {});
        throw error;
      }
    });
  }

  /** app-server с обработчиками моста; виден ходам он станет только в publishBackend. */
  function newAppServerClient(args, { extraEnv } = {}) {
    return new AppServerClient(codexExecutable, workspace, handleCodexNotification, args, {
      extraEnv, onExit: handleAppServerExit,
      // Ходы с номером: от них зависит, считать ли запрос без ответа зависанием (timeoutVerdict).
      liveTurns: () => slots.active().filter((slot) => slot.activeTurn?.id).length,
    });
  }

  /** Запросы поднимающегося app-server (потоки до publishBackend). */
  const clientRequest = (client) => (method, params) => client.request(method, params);

  /**
   * Поднят целиком — теперь его видят ходы и rpc. markReady и присвоение — в одном такте: выход
   * процесса между ними прийти не может, а вышедший раньше отклоняется (markReady бросает).
   */
  function publishBackend(client) {
    client.markReady();
    runtime.appServer = client;
    if (loginReread()) void saveState().catch(stateNotSaved);
  }

  /** Подъём app-server по одному: следующий ждёт конца предыдущего (удачного или нет). */
  function exclusiveBackend(task) {
    const run = runtime.backendChain.then(task);
    runtime.backendChain = run.catch(() => {}); // неудачу получит сам вызвавший — цепочке она безразлична
    return run;
  }


  /** Запрос к app-server. Его нет (завершился, ещё поднимается) — понятный отказ, а не TypeError. */
  function rpc(method, params) {
    if (!runtime.appServer) return Promise.reject(appServerError("down", `${method}: Codex app-server не запущен`));
    return runtime.appServer.request(method, params);
  }

  /**
   * app-server завершился сам, не по просьбе моста: turn/completed идущих ходов уже не придёт, и без
   * этого их чаты «печатали» бы вечно, отметка «не владельца» висела бы, а очередь стояла. Каждый
   * ход с номером снимается: «печатает» гаснет, его чату — что ход оборван, отметка хода — по
   * оставшимся. Ход без номера (turn/start ещё в пути) сообщит о себе сам: его запрос отклонён.
   * Номер оборванного хода остаётся в записи потока: поток продолжится веткой до последнего целого
   * хода, как после обрыва моста; остальные потоки — тем же потоком (thread/resume) перед своим
   * ходом. app-server поднимается заново с паузами (scheduleRestart) у всех движков и в обоих
   * режимах, кроме остановки моста. Сообщения, пришедшие за это время, ждут в очереди.
   */
  function handleAppServerExit(client) {
    // Завершился, пока поднимался (ходам не виден), — отказ получит тот, кто его поднимал.
    if (client !== runtime.appServer || !client.ready) return;
    runtime.appServer = null;
    if (localModel) { local.port = null; local.restartWaiting = false; }
    const cut = [];
    for (const slot of slots.all()) {
      const context = slot.activeTurn;
      // Новый app-server потоков не знает: каждый продолжится перед своим ходом.
      slots.unload(slot);
      if (!context?.id) continue;
      slot.activeTurn = null;
      stopTurnTimers(context);
      cut.push(slot.key);
      if (slot.key !== SHARED_SLOT) void slots.save(slot).catch(slotNotSaved);
      if (context.suppressDelivery) continue;
      // Весть — как доставка ответа: остановка моста (сон) ждёт её, а не обрывает.
      const notice = reportTrouble(context.chatId, context.replyTo, say("codex.appserver.stopped")).catch((error) => console.warn(`[app-server] чату ${context.chatId} не сообщено: ${formatError(error)}`));
      finalizationTasks.add(notice);
      void notice.finally(() => finalizationTasks.delete(notice));
    }
    helpersGone();
    console.error(`[app-server] завершился посреди работы; оборваны ходы: ${cut.join(", ") || "нет"}`);
    streamedItemsEver.clear();
    try { writeTurnOrigin(stateDir, slots.active().some((slot) => slot.activeTurn?.foreign)); } catch (error) { console.warn(`[ход] отметка хода не снята: ${formatError(error)}`); }
    void saveState().catch(stateNotSaved);
    chatStatus?.write();
    // Мост останавливается: заново не поднимать; очередь дождётся следующего запуска.
    if (runtime.stopping) { console.warn("[app-server] идёт остановка моста — заново не поднимается"); return; }
    // Снят как зависший — неудача, сколько бы ни проработал (иначе зависание раз в две минуты
    // поднималось бы вечно).
    scheduleRestart(restartPlan.exited(Date.now() - client.startedAt, { hung: client.abandoned, now: Date.now() }));
  }

  /** Следующий шаг подъёма app-server (restartPlan): попытка через паузу или отказ с вестью владельцу. */
  function scheduleRestart(decision) {
    clearTimeout(restart.timer);
    restart.timer = null;
    if (runtime.stopping) return;
    if (decision.giveUp) {
      restart.gaveUp = true;
      console.error("[app-server] поднять заново не удалось, попытки кончились: следующее сообщение человека попробует снова");
      if (decision.notify) notifyOwner("codex.appserver.failed_owner");
      // Ждущим в очереди — что сообщение не передано (submitToCodex), а не молчание.
      pumpInputs();
      return;
    }
    restart.gaveUp = false;
    console.warn(`[app-server] поднимаю заново через ${decision.delay / 1000} с`);
    restart.timer = setTimeout(() => {
      restart.timer = null;
      restart.running = true;
      void runLifecycleTransition(attemptRestart).catch((error) => console.error(`[app-server] ${formatError(error)}`));
    }, decision.delay);
    restart.timer.unref?.();
  }

  /** Попытка подъёма (под runLifecycleTransition: не наслаивается на ходы и остановку). */
  async function attemptRestart() {
    if (runtime.stopping) { restart.running = false; return; }
    try {
      if (localModel) await ensureLocalBackend();
      else await startCodexBackend();
    } catch (error) {
      restart.running = false;
      if (runtime.stopping) return;
      // Сервер моделей выключен — app-server тут ни при чём: следующий ход скажет об этом сам.
      if (error?.localNotice) {
        console.warn(`[app-server] ${error.message}`);
        pumpInputs();
        return;
      }
      console.error(`[app-server] не поднялся: ${formatError(error)}`);
      // Изоляция не подтвердилась — не сбой процесса, повтор не поможет: как при запуске, без
      // попыток; владельцу — один раз, ждущим — отказ. Новое сообщение человека проверит снова.
      if (error?.isolation) {
        restart.gaveUp = true;
        if (!restart.isolationNoticed) notifyOwner("codex.appserver.isolation_owner");
        restart.isolationNoticed = true;
        pumpInputs();
        return;
      }
      scheduleRestart(restartPlan.failed());
      return;
    }
    restart.running = false;
    restart.isolationNoticed = false;
    if (runtime.stopping) return;
    console.log("[app-server] поднят заново: разговоры продолжатся перед своими ходами");
    pumpInputs();
  }

  /** Владельцу в личку от панели: app-server не поднимается, агент не отвечает (key — текст словаря). */
  function notifyOwner(key) {
    const owner = ownerChat();
    if (!owner) { console.warn(`[app-server] писать владельцу некуда: ${tr(key)}`); return; }
    void sendText(owner, say(key)).catch((error) => console.error(`[app-server] владельцу не отправлено: ${formatError(error)}`));
  }

  /** Модель хода: у local — та, что стоит на сервере моделей (одна на машину). */
  const turnModel = () => (localModel && local.gateway?.modelId) || model;

  function buildSandboxPolicy() {
    if (sandbox === "danger-full-access") return { type: "dangerFullAccess" };
    if (sandbox === "read-only") return { type: "readOnly" };
    return {
      type: "workspaceWrite",
      writableRoots: [outboxDir, ...extraWritableRoots],
      networkAccess,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    };
  }

  return {
    buildSandboxPolicy, ensureLocalBackend, localNoticeError, rpc, scheduleRestart,
    startCodexBackend, turnModel,
  };
}
