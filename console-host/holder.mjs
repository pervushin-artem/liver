// Держатель консоли одного агента (Windows): псевдоконсоль (ConPTY через node-pty), в ней —
// лаунчер агента, как раньше во вкладке Windows Terminal. Окно Liver показывает экран и
// печатает в него через сервер панели, служба агентов набирает строки целиком (type).
//
// Свой держатель у каждого агента, а не один общий (независимая проверка 04.12.2026):
// - живёт ровно столько, сколько агент, — без таймеров простоя и гонок «закрылся, пока
//   открывали»;
// - упал держатель — пострадал один агент, а не все разом;
// - новая версия кода приходит сама при следующем запуске агента, протоколы разных версий
//   не сталкиваются.
// Дерево процессов: node(holder) → powershell(лаунчер) → claude.exe — для поиска копий
// (ДУБЛЬ) то же, что было под Windows Terminal. Будильник (panel/wake-agent.ps1,
// AttachConsole) работает с псевдоконсолью так же — проверено вживую.
//
// Экран для нового зрителя — невидимый терминал (@xterm/headless) с тем же выводом:
// снимок — его сериализация, а не хвост сырого вывода (хвост, начатый посреди
// управляющей последовательности, рисует мусор). Ширину знаков он считает как ConPTY, а окно —
// по той же таблице, которую получает со снимком (console-core/console-width.mjs: иначе
// строки с эмодзи съезжают и оставляют на экране куски прежних кадров).
//
// Ничего с экрана и ничего из ввода не пишется на диск: там бывают коды входа.
//
// Медленный зритель не копит память держателя: вывод ему пишется в очередь канала, и если там
// больше STREAM_BACKLOG_LIMIT (console-core/bounded.mjs) сверх его снимка, держатель рвёт канал.
// Сервер панели закрывает поток окна, окно подключается заново и получает свежий снимок —
// экран тот же, без дыр. Тот же предел — у вывода, который копится новому зрителю, пока
// невидимый терминал готовит снимок: под очень большим потоком (вывод огромного файла) новый
// зритель может переподключаться, пока поток не стихнет, — память держателя важнее.

import { chmodSync, mkdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

import { HOLDER_STATUS_FILE } from "../console-core/agent-launchers.mjs";
import { STREAM_BACKLOG_LIMIT, streamLagging } from "../console-core/bounded.mjs";
import { CLEAR_DELAY_MS, READY_MS, beforeDeadline, failed, isReceiptPath, lateText, typeOnce } from "../console-core/console-line.mjs";
import { conptyUnicode } from "../console-core/console-width.mjs";
import { ipcPath } from "../console-core/platform/paths.mjs";
import { START_SLACK_MS, processStartedAt } from "../console-core/platform/process-start.mjs";
import { pidAlive } from "../console-core/platform/processes.mjs";
import { limiter } from "../console-core/queues.mjs";
import { CONSOLE_MIN_ROWS, PROTOCOL, consoleSize, lineReader, newKey, send } from "../console-core/holder-protocol.mjs";
import { newNonce, sameSecret, sign } from "../console-core/signature.mjs";

export const STATUS_FILE = HOLDER_STATUS_FILE;
const SCROLLBACK = 1000;
const MAX_INPUT = 64 * 1024;
const MAX_TYPING = 16;   // вводов (type) в очереди: каждый держит консоль около секунды
const MAX_HELD = 256 * 1024;   // ввод человека, ждущий конца ввода службы, знаков

// Пульс: держатель раз в 10 с обновляет время изменения своего файла состояния. Файл,
// который давно не обновлялся, остался от убитого держателя (TerminateProcess, сбой,
// перезагрузка), и его pid мог достаться чужому процессу (console-core/holder-client.mjs: holderFresh).
export const PULSE_MS = 10_000;


function writeStatus(file, status) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  writeFileSync(temp, JSON.stringify(status, null, 2), { mode: 0o600 });
  try { chmodSync(temp, 0o600); } catch { /* Windows: права наследуются от каталога агента */ }
  renameSync(temp, file);
}

const pipePath = (name, platform = process.platform) => ipcPath(name, platform);

/**
 * Держатель. spec — {file, args, cwd, env, title}: что запустить (строит вызывающий из своего
 * кода, по сети не приходит). runtime — {pty, headless, serialize} (runtime.mjs).
 * onExit(code) — агент вышел, держатель закрылся.
 *
 * Порядок: сначала канал, потом агент. Не открылся канал — агент НЕ запущен, и запустивший
 * может спокойно открыть прежнюю вкладку; наоборот вышла бы вторая копия агента (ДУБЛЬ).
 */
export function createHolder({ agentId, statusDir, spec, runtime, cols = 120, rows = CONSOLE_MIN_ROWS, runtimeName = "", platform = process.platform, backlogLimit = STREAM_BACKLOG_LIMIT, isAlive = pidAlive, startedAtOf = processStartedAt, onExit = () => {} }) {
  const key = newKey();
  const name = `liver-console-${newNonce()}`;
  const path = pipePath(name, platform);
  const statusFile = join(statusDir, STATUS_FILE);
  const clients = new Set();   // подписанные на вывод
  const waiting = new Map();   // ждут снимка: socket → {out: вывод, пришедший за это время, size: его знаков}
  const sockets = new Set();   // все подключения: при закрытии рвутся все, иначе процесс не выйдет
  const snapshotSize = new Map(); // socket → длина отданного ему снимка: он законно ждёт в очереди канала

  // Отставший зритель — вон (см. начало файла): он переподключится и получит свежий снимок.
  function dropLagging(socket) {
    clients.delete(socket);
    waiting.delete(socket);
    socket.destroy();
  }
  function deliver(socket, message) {
    if (streamLagging(socket, backlogLimit, snapshotSize.get(socket))) dropLagging(socket);
    else send(socket, message);
  }

  const screen = new runtime.headless.Terminal({ cols, rows, scrollback: SCROLLBACK, allowProposedApi: true });
  const serializer = new runtime.serialize.SerializeAddon();
  screen.loadAddon(serializer);
  const widths = conptyUnicode();
  screen.unicode.register(widths.provider);
  screen.unicode.activeVersion = widths.table.version;
  // На запросы программы (позиция курсора, атрибуты устройства, режимы) отвечает невидимый
  // терминал держателя — ровно один ответ, сколько бы окон ни смотрело и даже без окон.
  // xterm.js в окне эти запросы глотает (terminals.js), иначе ответов было бы по одному от зрителя.
  screen.onData?.((reply) => { if (child && exited === null) child.write(reply); });

  let child = null;
  let title = spec.title ?? agentId;
  let exited = null;
  screen.onTitleChange?.((value) => { title = String(value).slice(0, 200); });

  const server = createServer({ allowHalfOpen: false }, (socket) => {
    const holderNonce = newNonce();
    let trusted = false;
    sockets.add(socket);
    send(socket, { type: "hello", protocol: PROTOCOL, nonce: holderNonce });
    socket.setTimeout(10_000, () => { if (!trusted) socket.destroy(); });
    socket.on("error", () => {});
    socket.on("close", () => { answered(socket, null, "the asker has gone"); clients.delete(socket); waiting.delete(socket); sockets.delete(socket); snapshotSize.delete(socket); });
    lineReader(socket, (message) => {
      if (closed) return;
      if (!trusted) {
        // Клиент: {type:"auth", nonce, proof}. proof — подпись над nonce держателя, nonce —
        // для нашей ответной подписи. Неверно — разрыв без объяснений.
        if (message.type !== "auth" || !sameSecret(sign(key, "client", holderNonce), message.proof) || typeof message.nonce !== "string") { socket.destroy(); return; }
        trusted = true;
        socket.setTimeout(0);
        send(socket, { type: "ready", proof: sign(key, "holder", message.nonce), agentId, title, cols: screen.cols, rows: screen.rows, exited, typing: true });
        return;
      }
      handle(socket, message);
    });
  });

  // Ввод службы агентов — по одному и целиком: стереть строку, текст, пауза, Enter, квитанция. Квитанцию
  // пишет держатель: служба, упавшая посреди ввода, найдёт её после перезапуска и не напечатает
  // строку второй раз. Перед самой печатью, когда очередь дошла, проверяется, что под номером агента —
  // тот же процесс, и служба подтверждает, что он всё ещё простаивает (ask → answer).
  const oneByOne = limiter(1);
  let typing = 0;
  const asked = new Set(); // вопросы службе: { socket, id, done }
  function answered(socket, id, refusal) {
    for (const question of asked) if (question.socket === socket && (id === null || question.id === id)) question.done(refusal);
  }
  function ask(socket, id) {
    return new Promise((resolve) => {
      const question = { socket, id, done: (refusal) => { clearTimeout(timer); asked.delete(question); resolve(refusal); } };
      const timer = setTimeout(() => question.done("the asker did not answer"), READY_MS);
      asked.add(question);
      if (!send(socket, { type: "ask", id })) question.done("the asker has gone");
    });
  }
  async function otherProcess(pid, startedAt) {
    if (startedAt === 0) return ""; // служба времени запуска не знает
    const at = await startedAtOf(pid);
    return at !== null && Math.abs(at - startedAt) <= START_SLACK_MS ? "" : "the agent process is gone or its number belongs to another process";
  }

  // Клавиши человека, пока печатает служба, ждут её Enter: иначе буквы смешались бы с её строкой, а
  // Ctrl+C стёр бы её, и Enter отправил бы пустую. Сверх предела ввод не принимается, но не Ctrl+C.
  let held = null; // { pieces, size, full } — идёт ввод службы
  function userInput(data) {
    if (!child || exited !== null) return;
    if (!held) { child.write(data); return; }
    held.full ||= held.size + data.length > MAX_HELD;
    if (held.full && !data.includes("\u0003")) return;
    held.pieces.push(held.full ? "\u0003" : data);
    held.size += data.length;
  }
  async function releaseHeld() {
    // Одним куском со строкой службы или со своим Enter программа приняла бы набранное за вставку.
    // Нажатое, пока отдаём, встаёт в конец: порядок клавиш прежний.
    let last = "\r";
    for (let i = 0; i < (held?.pieces.length ?? 0) && !closed && exited === null; i++) {
      const piece = held.pieces[i];
      if (i === 0 || (piece === "\r" && last !== "\r")) await pause(CLEAR_DELAY_MS);
      if (!closed && exited === null) child.write(piece);
      last = piece;
    }
    held = null;
  }

  async function type(socket, { id, text, receipt, notAfter, pid, startedAt = 0, ask: asks = false }) {
    if (typeof text !== "string" || text.length > MAX_INPUT || !isReceiptPath(receipt) || typeof notAfter !== "string" || !(startedAt >= 0)) return failed("bad input request");
    if (typing >= MAX_TYPING) return failed("the console is busy");
    typing++;
    // Срок настал в очереди — отказ сразу, и очередь дошла — не печатать: ответ уже дан.
    let begun = false;
    let refused = false;
    const turn = oneByOne(async () => {
      try {
        if (refused) return failed(lateText(notAfter));
        begun = true;
        try {
          const answer = await typeOnce({
            refusal: () => (closed || !child || exited !== null || !isAlive(pid) ? "the agent has exited" : ""),
            ready: async (over) => await otherProcess(pid, startedAt) || (asks && !over() ? await ask(socket, id) : ""),
            clear: () => { held = { pieces: [], size: 0, full: false }; child.write("\u0015"); },
            text: (line) => child.write(line),
            enter: () => child.write("\r"),
          }, { text, receipt, notAfter });
          // Строка набрана без Enter — стереть: иначе к ней дописалось бы набранное человеком.
          if (held && answer.result === "failed" && !closed && exited === null) child.write("\u0015");
          return answer;
        } finally { await releaseHeld(); }
      } finally { typing--; }
    });
    return beforeDeadline(turn, notAfter, () => {
      if (begun) return turn;
      refused = true;
      return failed(lateText(notAfter));
    });
  }

  function handle(socket, message) {
    switch (message.type) {
      case "type":
        type(socket, message).then((answer) => send(socket, { type: "typed", id: message.id, ...answer }));
        break;
      case "answer":
        answered(socket, message.id, String(message.refusal ?? "no answer"));
        break;
      case "subscribe": {
        // Невидимый терминал разбирает вывод не сразу (write асинхронный): снимок берём,
        // когда разобрано всё, что уже пришло, а вывод, пришедший за это время, копим и
        // отдаём следом — иначе у нового зрителя выпал бы кусок экрана.
        if (clients.has(socket) || waiting.has(socket)) break;
        waiting.set(socket, { out: [], size: 0 });
        screen.write("", () => {
          const held = waiting.get(socket);
          waiting.delete(socket);
          if (!held || socket.destroyed || closed) return;
          snapshotSize.set(socket, send(socket, { type: "snapshot", data: serializer.serialize({ scrollback: SCROLLBACK }), cols: screen.cols, rows: screen.rows, title, unicode: widths.table }));
          for (const out of held.out) send(socket, { type: "out", data: out });
          clients.add(socket);
        });
        break;
      }
      case "write": {
        const data = typeof message.data === "string" ? message.data : "";
        if (data && data.length <= MAX_INPUT) userInput(data);
        break;
      }
      case "resize": {
        // Ниже CONSOLE_MIN_ROWS — до него (holder-protocol.mjs: иначе перерисовки Claude Code копятся
        // в прокрутке). Тот же размер — ничего: лишний сигнал «размер сменился» — это лишняя
        // полная перерисовка у программы. Новый размер узнают все зрители (size): окна с
        // разными размерами показывают один экран — последний заданный.
        const size = consoleSize(message.cols, message.rows);
        if (!size || !child || exited !== null || (size.cols === screen.cols && size.rows === screen.rows)) break;
        child.resize(size.cols, size.rows);
        screen.resize(size.cols, size.rows);
        for (const client of clients) deliver(client, { type: "size", cols: size.cols, rows: size.rows });
        break;
      }
      default:
        socket.destroy();
    }
  }

  function start() {
    child = runtime.pty.spawn(spec.file, spec.args, { name: "xterm-256color", cols, rows, cwd: spec.cwd, env: spec.env });
    child.onData((data) => {
      if (closed) return;   // ConPTY может отдать хвост вывода уже после выхода программы
      screen.write(data);
      const out = Buffer.from(data, "utf8").toString("base64");
      for (const client of clients) deliver(client, { type: "out", data: out });
      // Ждущий снимка копит вывод в памяти держателя — с тем же пределом.
      for (const [socket, held] of waiting) {
        held.out.push(out);
        held.size += out.length;
        if (held.size > backlogLimit) dropLagging(socket);
      }
    });
    child.onExit(({ exitCode }) => {
      exited = exitCode ?? 0;
      for (const client of clients) send(client, { type: "exit", code: exited });
      close();
      onExit(exited);
    });
  }

  let closed = false;
  let pulse = null;
  function close() {
    if (closed) return;
    closed = true;
    clearInterval(pulse);
    for (const socket of sockets) socket.end();
    // Кто не закрылся сам за секунду — рвём: держатель после выхода агента не должен висеть.
    setTimeout(() => { for (const socket of sockets) socket.destroy(); }, 1000).unref();
    server.close();
    rmSync(statusFile, { force: true });
    screen.dispose();
  }

  const ready = new Promise((resolve, reject) => {
    server.once("error", reject);
    // Первый экземпляр канала с этим именем: занято — ошибка, а не тихое подключение к чужому.
    server.listen({ path, exclusive: true }, () => {
      try { start(); } catch (error) { server.close(); screen.dispose(); reject(error); return; }
      writeStatus(statusFile, { protocol: PROTOCOL, agentId, pid: process.pid, childPid: child.pid, pipe: path, key, runtime: runtimeName, title: String(spec.title ?? agentId).slice(0, 120), startedAt: new Date().toISOString() });
      pulse = setInterval(() => { try { const now = new Date(); utimesSync(statusFile, now, now); } catch { /* файл убрали — держатель всё равно жив */ } }, PULSE_MS);
      pulse.unref();
      resolve();
    });
  });

  return {
    ready, statusFile, key, path,
    get childPid() { return child?.pid ?? null; },
    /** Закрыть консоль: программа в ней получает конец псевдоконсоли и завершается. */
    kill() { try { child?.kill(); } catch { /* уже вышла */ } },
    close,
  };
}
