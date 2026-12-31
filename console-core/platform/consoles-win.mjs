// Ввод в консоль агента на Windows (createConsoles, consoles.mjs). Открывает консоли запуск агентов
// (agent-launch-win.mjs), закрывает — остановка (agent-stop.mjs); здесь — только набрать строку:
// - консоль внутри Liver — просьбой держателю (console-host/holder.mjs, сообщение type): он печатает
//   сам, по одному вводу, и сам пишет квитанцию;
// - вкладка Windows Terminal или своё окно, а также держатель прежней версии, который печатать не
//   умеет, — помощником panel/wake-agent.ps1: прицепиться к чужой консоли может только процесс,
//   отцепившийся от своей.
// Просьба ушла держателю — помощник её уже не повторяет: строка напечаталась бы дважды.
//
// Помощник — ребёнок службы без окна, со сроком: снятый по сроку или вместе со службой, он не
// напечатает строку, о которой уже ответили.

import { existsSync, rmSync } from "node:fs";
import { join, win32 } from "node:path";

import { HOLDER_STATUS_FILE, REPO, holderDir } from "../agent-launchers.mjs";
import { deadline, failed, inputFiles, lateText, refusalOf, tooLate, typed, unknown } from "../console-line.mjs";
import { writeFileAtomic } from "../fsutil.mjs";
import { connectHolder, holderFresh, readHolderStatus } from "../holder-client.mjs";
import { consoleHome } from "../paths.mjs";
import { limiter, turnByKey } from "../queues.mjs";
import { windowsPowerShellEnv } from "../winps.mjs";
import { windowsProgram } from "./exec-search.mjs";
import { pidAlive } from "./processes.mjs";
import { runFile } from "./tree-job-tool.mjs";

/** Срок помощника: старт PowerShell на холодной машине, замок консоли (30 с) и сама печать. */
const HELPER_MS = 120_000;
/** То же держателю: ему запускать нечего. */
const HOLDER_MS = 30_000;
/** Позже срока бывает только сама печать, около секунды (beforeDeadline, console-line.mjs): ответа ждут на столько дольше. */
const REPLY_MARGIN_MS = 10_000;
/** Помощников разом: каждый — powershell.exe на секунды. */
const HELPERS = 3;

const timeLeft = (until) => Math.max(0, Date.parse(until) - Date.now()) + REPLY_MARGIN_MS;
const startedAt = ({ created }) => Math.round(created) || 0;

/**
 * Помощник с -Ask под замком консоли, прямо перед печатью, пишет «ready» и ждёт строку: go — печатать,
 * иное — нет. Возвращает, чем отказано ("" — не отказывали).
 */
function answerHelper(child, ready) {
  let heard = "";
  let refusal = "";
  child.stdin?.on("error", () => { /* помощник уже вышел: итог — по его коду */ });
  const listen = async (chunk) => {
    heard += chunk;
    if (!/^ready\s/m.test(heard)) return;
    child.stdout.off("data", listen);
    refusal = await refusalOf(ready).catch((error) => error.message);
    child.stdin.end(refusal ? "stop\n" : "go\n");
  };
  child.stdout?.on("data", listen);
  return () => refusal;
}

/** Параметры, кроме env, — для проверок. */
export function createWindowsConsoles({ env = process.env, root = REPO, run = runFile, connect = connectHolder, alive = pidAlive, helperMs = HELPER_MS, holderMs = HOLDER_MS } = {}) {
  const inTurn = turnByKey();
  const slot = limiter(HELPERS);

  /** Держатель этой консоли, который умеет печатать, или null. */
  async function holderOf({ kind, id, launcher, inLiver }) {
    if (!inLiver) return null;
    const file = join(holderDir(kind, id, env), HOLDER_STATUS_FILE);
    const status = readHolderStatus(file);
    // Держатель другого запуска агента: лаунчер в его консоли — не тот, что над процессом агента.
    if (!status || status.childPid !== launcher.pid || !holderFresh(file, status, { isAlive: alive })) return null;
    let client;
    try { client = await connect(status); } catch { return null; } // не отвечает — печатает помощник
    if (client.info.typing) return client;
    client.close();
    return null;
  }

  async function byHolder(client, target, text, { receipt }, until, ready) {
    try {
      const answer = await client.type({ pid: target.pid, startedAt: startedAt(target), text, receipt, notAfter: until }, { timeoutMs: timeLeft(until), ready });
      return answer.result === "unknown" && existsSync(receipt) ? typed() : answer;
    } finally { client.close(); }
  }

  async function byHelper(target, text, { file, receipt }, until, ready) {
    if (tooLate(until)) return failed(lateText(until));
    writeFileAtomic(file, text); // снова: пока ждали места, файл успел постареть
    const timeout = timeLeft(until);
    let refusal = () => "";
    const { status, error, stdout } = await run(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", win32.join(root, "panel", "wake-agent.ps1"), "-ProcessId", String(target.pid), "-StartedAt", String(startedAt(target)), "-MessagePath", file,
      "-ReceiptPath", receipt, "-NotAfter", until, "-LogPath", join(consoleHome(env), "wake.log"), ...(ready ? ["-Ask"] : [])],
    { cwd: root, env: windowsPowerShellEnv(env), timeout, started: (child) => { if (ready) refusal = answerHelper(child, ready); } });
    if (status === 0 || existsSync(receipt)) return typed();
    if (refusal()) return failed(refusal());
    const problem = `wake-agent.ps1: ${error?.killed ? `no answer in ${Math.round(timeout / 1000)} s` : error?.message ?? `exit ${status}, see wake.log`}`;
    // Помощник говорит, что начал печатать и что не вышло. Начал и замолчал — Enter мог уйти.
    const steps = String(stdout).split(/\s+/);
    return steps.includes("typing") && !steps.includes("failed") ? unknown(problem) : failed(problem);
  }

  /**
   * Файл ввода лежит, пока ввод идёт, — и когда печатает держатель, которому он не нужен: служба упала,
   * а держатель допечатывает — сменившая её (этой версии или PowerShell) по файлу видит, что надо ждать.
   */
  async function withInputFile(file, text, type) {
    writeFileAtomic(file, text);
    try { return await type(); } finally {
      try { rmSync(file, { force: true }); } catch { /* файл занят: итог ввода от этого не меняется, остаток уберёт console-input.mjs */ }
    }
  }

  return {
    available: () => true,
    /**
     * Набрать строку в консоль агента. agent — { kind, id } и строка поиска агентов (agent-search.mjs):
     * process, launcher, inLiver. Процесса агента или его лаунчера нет (запущен вручную, ещё
     * поднимается) — отказ: в консоли без агента строку прочла бы оболочка.
     * notAfter и свой срок считаются от этого вызова, ожидание очереди в них входит; ready — простаивает ли
     * ещё агент, спрашивается, когда очередь дошла, перед самой печатью.
     * Ответ — { result: typed | failed | unknown, problem } (console-line.mjs), исключений нет.
     */
    async input(agent, text, { dir, key, notAfter = "", ready = null }) {
      const { process: target, launcher } = agent;
      if (!(target?.pid > 0) || !(launcher?.pid > 0)) return failed("no agent process in a console of the panel");
      const files = inputFiles(dir, key);
      const byHolderUntil = deadline(notAfter, holderMs);
      const byHelperUntil = deadline(notAfter, helperMs);
      return inTurn(target.pid, async () => {
        if (!alive(target.pid)) return failed("the agent process has exited");
        if (existsSync(files.receipt)) return typed("already typed, the receipt is present");
        if (tooLate(byHelperUntil)) return failed(lateText(byHelperUntil));
        const client = await holderOf(agent);
        return withInputFile(files.file, text, () => (client
          ? byHolder(client, target, text, files, byHolderUntil, ready)
          : slot(() => byHelper(target, text, files, byHelperUntil, ready))));
      }).catch((error) => failed(error.message)); // до печати: печатающие отвечают сами
    },
  };
}
