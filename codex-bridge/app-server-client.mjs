// Процесс `codex app-server` и его JSON-RPC по stdio (docs/CODEX.md): запросы со сроком, уведомления, запросы сервера к мосту, остановка. Подъём и перезапуск — app-server-lifecycle.mjs.
import { dirname, join } from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { codexLoginRefusal } from "../console-core/codex-login.mjs";
import { killTree, prepareTree, spawnTree } from "../console-core/platform/process-tree.mjs";
import { late } from "../console-core/wiring.mjs";
import { isSlowAnswer, timeoutVerdict } from "./app-server-restart.mjs";
import { delay, formatError } from "./bridge-util.mjs";
import { childEnv } from "./child-env.mjs";

/** Ошибка app-server с видом для человека (errorForOwner): stopped, timeout, down, failed. */
export function appServerError(kind, detail) {
  const error = new Error(detail);
  error.appServerKind = kind;
  return error;
}

// Что делать при разлогине — одним понятным сообщением, а не сырой ошибкой.
const BRIDGE_DIR = dirname(fileURLToPath(import.meta.url));
const CODEX_CLI = `node "${join(BRIDGE_DIR, "node_modules", "@openai", "codex", "bin", "codex.js")}"`;
/** Что делать — в консоль, по виду отказа (codexLoginRefusal). Человеку — кнопка панели: она одна на Windows, macOS и Linux. */
const LOGIN_HELP_CONSOLE = {
  restart: "Вход в ChatGPT на этом компьютере сменился, а запущенный Codex держит прежний. Нажмите «Перезапустить» у агента в панели Liver: разговор сохранится.",
  login: `Вход в Codex истёк. Нажмите «Подключить ChatGPT» в панели Liver или войдите в терминале: ${CODEX_CLI} login — откроется браузер. После входа напишите агенту что угодно.`,
};
/** Виды отказа, о которых консоль уже сказала. */
const loginHelpShown = new Set();

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function defineAppServerClient(bridge) {
  const { approvalPolicy, requestTimeoutMs, runtime } = bridge;
  const { runPanelTool } = late(bridge, "мост Codex");

  class AppServerClient {
    constructor(executable, cwd, notificationHandler, extraArgs = [], { extraEnv = {}, onExit = null, liveTurns = () => 0 } = {}) {
      this.executable = executable;
      this.extraArgs = extraArgs;
      // Добавка к окружению моста (агент на локальной модели: CODEX_HOME и ключ шлюза).
      this.extraEnv = extraEnv;
      this.cwd = cwd;
      this.notificationHandler = notificationHandler;
      // Завершился сам, не по stop(): мосту — снять идущие ходы (handleAppServerExit).
      this.onExit = onExit;
      // Сколько ходов идёт (timeoutVerdict): запрос без ответа при идущих ходах ещё не зависание.
      this.liveTurns = liveTurns;
      // Запросов подряд без ответа; любой ответ — с нуля. abandoned — снят как зависший.
      this.timeoutsInRow = 0;
      this.abandoned = false;
      this.nextId = 1;
      this.pending = new Map();
      this.child = null;
      // ready — поднят целиком (изоляция проверена): только такой, завершившись сам, поднимается
      // заново; startedAt — сколько он проработал (restartPlan.exited).
      this.ready = false;
      this.exited = false;
      this.startedAt = 0;
    }

    /** Поднят целиком. Завершился раньше — отказ: тот, кто поднимал, попробует снова. */
    markReady() {
      if (this.exited) throw appServerError("stopped", "Codex app-server завершился, пока поднимался");
      this.ready = true;
    }

    async start() {
      await prepareTree({ signal: runtime.stop?.signal });
      if (this.stopRequested || runtime.stopping) throw appServerError("stopped", "Codex app-server остановлен до запуска");
      this.startedAt = Date.now();
      // Не уложился в срок — снимается вместе с запущенными командами (spawnTree, killTree).
      // PowerShell shell snapshots пока не поддерживаются самим Codex и только
      // создают шумовой WARN; отключаем их для этого Windows-моста.
      this.child = spawnTree(this.executable, ["app-server", "--stdio", "--disable", "shell_snapshot", ...(this.extraArgs ?? [])], {
        cwd: this.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: childEnv(process.env, this.extraEnv),
      });
      this.child.stderr.setEncoding("utf8");
      this.child.stderr.on("data", (chunk) => {
        const text = chunk.trimEnd();
        if (!text) return;
        // Разлогин даёт десятки одинаковых строк в секунду. Первую показываем с инструкцией,
        // повторы — нет. Узнаётся только по словам самого Codex: «401» встречается и в метках времени.
        const refusal = codexLoginRefusal(text);
        if (refusal) {
          if (!loginHelpShown.has(refusal)) {
            loginHelpShown.add(refusal);
            console.error(`[app-server] ${text.split("\n")[0].slice(0, 300)}`);
            console.error(`[auth] ${LOGIN_HELP_CONSOLE[refusal]}\n[auth] Повторы этой ошибки дальше скрыты.`);
          }
          return;
        }
        console.error(`[app-server] ${text}`);
      });
      // Не запустился (ENOENT, EACCES) или канал закрылся под записью (EPIPE): событие 'error'
      // без слушателя завершило бы весь мост. Ждущие запросы получают ошибку; выход процесса,
      // если он был, придёт своим 'exit'.
      this.child.on("error", (error) => {
        console.error(`[app-server] ${formatError(error)}`);
        this.rejectPending(error);
      });
      this.child.stdin.on("error", (error) => {
        if (!this.stopRequested) console.error(`[app-server stdin] ${formatError(error)}`);
      });
      this.child.on("exit", (code, signal) => {
        this.exited = true;
        const error = appServerError("stopped", `Codex app-server stopped: code=${code}, signal=${signal}`);
        this.rejectPending(error);
        if (!runtime.stopping && !this.stopRequested) console.error(error.message);
        if (!this.stopRequested) this.onExit?.(this);
      });

      const lines = readline.createInterface({ input: this.child.stdout });
      lines.on("line", (line) => this.handleLine(line));

      await this.request("initialize", {
        clientInfo: {
          name: "agent_console_telegram_codex",
          title: "Agent Console Telegram Codex Bridge",
          version: "2.0.0",
        },
        capabilities: {
          experimentalApi: true,
          requestAttestation: false,
        },
      });
      this.notify("initialized", {});
    }

    /**
     * Запрос; ответа нет за requestTimeoutMs — отказ (вид timeout), поздний ответ отбрасывается.
     * Отказ — только этому запросу: ходы других чатов идут дальше. Процесс снимается как
     * зависший, только когда это явно зависание (timeoutVerdict).
     */
    request(method, params = {}) {
      // Процесс уже завершился, а канал ещё принимает запись: ответа не будет — отказ сразу.
      if (this.exited) return Promise.reject(appServerError("stopped", `${method}: Codex app-server уже завершился`));
      const id = this.nextId++;
      return new Promise((resolveRequest, rejectRequest) => {
        const timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          if (!isSlowAnswer(method)) this.timeoutsInRow++;
          const verdict = timeoutVerdict({ method, timeoutsInRow: this.timeoutsInRow, liveTurns: this.liveTurns() });
          console.error(`[app-server] ${method}: нет ответа за ${requestTimeoutMs / 1000} с — запрос отклонён${verdict === "kill" ? ", процесс завис: снимаю и поднимаю заново" : ""}`);
          rejectRequest(appServerError("timeout", `${method}: Codex app-server не ответил за ${requestTimeoutMs} мс`));
          if (verdict === "kill") this.abandon();
        }, requestTimeoutMs);
        timer.unref?.();
        const settle = (done) => (value) => { clearTimeout(timer); done(value); };
        this.pending.set(id, { resolve: settle(resolveRequest), reject: settle(rejectRequest), method });
        // Не записалось — запрос не ждёт ответа, которого не будет.
        try { this.write({ method, id, params }); } catch (error) { this.pending.delete(id); clearTimeout(timer); rejectRequest(error); }
      });
    }

    rejectPending(error) {
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
    }

    notify(method, params = {}) {
      this.write({ method, params });
    }

    write(message) {
      if (!this.child?.stdin?.writable) throw appServerError("stopped", "Codex app-server stdin is unavailable");
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    }

    handleLine(line) {
      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        console.error(`[app-server json] ${formatError(error)}`);
        return;
      }

      if (Object.hasOwn(message, "id") && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) {
        // Ответил, пусть и поздно, — процесс жив: счёт запросов без ответа с нуля.
        this.timeoutsInRow = 0;
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message ?? JSON.stringify(message.error)}`));
        else pending.resolve(message.result);
        return;
      }

      if (Object.hasOwn(message, "id") && message.method) {
        this.handleServerRequest(message);
        return;
      }

      if (message.method) this.notificationHandler(message);
    }

    handleServerRequest(message) {
      const { id, method, params = {} } = message;
      if (method === "currentTime/read") {
        this.write({ id, result: { currentTimeAt: Math.floor(Date.now() / 1000) } });
        return;
      }

      if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
        console.warn(`[app-server request] ${method} — отклонено: approvals=${approvalPolicy}`);
        this.write({ id, result: { decision: "decline" } });
        return;
      }

      if (method === "item/permissions/requestApproval") {
        // Просит модель, а подтвердить в Telegram некому. Выдать — значит снять изоляцию
        // проекта (файлы, сеть) по её же просьбе. Права агента задаёт только реестр.
        console.warn(`[app-server request] ${method} — дополнительные права не выданы: approvals=${approvalPolicy}`);
        this.write({ id, result: { permissions: {}, scope: "turn" } });
        return;
      }

      if (method === "mcpServer/elicitation/request") {
        console.warn("[app-server request] MCP elicitation нельзя безопасно показать в Telegram — отклонено.");
        this.write({ id, result: { action: "decline", content: null, _meta: null } });
        return;
      }

      // Потоки, созданные до инструментов через MCP, помнят прежние dynamicTools: зовут их же.
      if (method === "item/tool/call") {
        const name = params.namespace ? `${params.namespace}.${params.tool}` : params.tool;
        // app-server перезапустился, пока шёл инструмент: ответ отдать некому — запись в журнал,
        // а не необработанный отказ, который завершил бы мост.
        void runPanelTool(name, params.arguments, { threadId: params.threadId }).then((reply) => {
          this.write({ id, result: { contentItems: [{ type: "inputText", text: reply.text }], success: reply.success } });
        }).catch((error) => console.warn(`[app-server] ответ инструмента ${name} не отдан: ${formatError(error)}`));
        return;
      }

      console.error(`[app-server request] Неподдерживаемый запрос: ${method}`);
      this.write({
        id,
        error: { code: -32601, message: `Unsupported app-server request: ${method}` },
      });
    }

    /** Завис: снять процесс без просьбы остановиться — выход придёт как сбой, и мост поднимет его заново. */
    abandon() {
      if (this.child && this.child.exitCode === null && !this.stopRequested) {
        this.abandoned = true;
        killTree(this.child);
      }
    }

    async stop(timeoutMs = 5000) {
      this.stopRequested = true;
      if (!this.child || this.child.exitCode !== null) return;
      const child = this.child;
      const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
      child.stdin.end();
      const timedOut = await Promise.race([
        exited.then(() => false),
        delay(timeoutMs).then(() => true),
      ]);
      if (timedOut && child.exitCode === null) {
        killTree(child);
        await Promise.race([exited, delay(2000)]);
      }
    }
  }

  return AppServerClient;
}
