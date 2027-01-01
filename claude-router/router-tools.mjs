// Канал инструментов сессий чатов: pipe роутера, секрет сессии, вызовы инструментов, данные
// владельца, исходящие и скачанные файлы (router.mjs — корень сборки; reply — router-reply.mjs).
import { createServer } from "node:net";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { timingSafeEqual } from "node:crypto";

import { SECRETS, snapshotAgentFile } from "../console-core/agent-outbound-file.mjs";
import { assertHtmlFile, editOwnMessage, pdfTitle, reactionOf } from "../console-core/telegram-chat-actions.mjs";
import { lineReader } from "../console-core/json-lines.mjs";
import { chatAllowed, isChatKey } from "../console-core/telegram-gate.mjs";
import { partialReplyText, telegramNotSent } from "../console-core/telegram-delivery.mjs";
import { pollPayload, pollResultText, pollSentText } from "../console-core/telegram-poll.mjs";
import { chatRouterEndpoint } from "../console-core/platform/endpoint.mjs";
import { localDiskRoot } from "../console-core/platform/paths.mjs";
import { claudeProjectsRoot } from "../console-core/session-state.mjs";
import { chatNewsText } from "../console-core/chat-news.mjs";
import { late } from "../console-core/wiring.mjs";
import { OWNER_TOOLS } from "./session-runner.mjs";
import { profileFor } from "./chat-profiles.mjs";
import { OWNER_ONLY_TEXT, chatHistory, findTranscript, listChats, noChatText, sharedHistory } from "./owner-history.mjs";
import { renderPdfInto } from "./pdf-render.mjs";
import { sandboxMissing } from "./sandbox.mjs";
import { computerGateStep, computerNews } from "./router-computer.mjs";
import { createReply } from "./router-reply.mjs";

/** Зависимости — из объекта роутера: значения сразу, функции других модулей — при вызове (late). */
export function createToolChannel(router) {
  const { spec, env, stateDir, consoleHome, workDir, store, log, tg, chatLog, chats, labels, bySecret, relay, loop, addressing, botUsername, ownerId, ownerKey, profiles, loadAccess, panelT } = router;
  const { computerState, readSharedSessionId } = late(router, "роутер чатов");

  const pipeName = chatRouterEndpoint(stateDir); // роутер уже владеет каталогом (lease выше)
  // Строки длиннее MAX_LINE и не JSON — разрыв (console-core/json-lines.mjs): подключиться
  // может любой процесс компьютера, до секрета тоже. Вызовы одной сессии идут по очереди, в
  // порядке прихода (ответы в Telegram не перемешиваются); только разрешение — сразу, мимо
  // очереди: оно ждёт владельца, а остальное его ждать не должно. Ответ находит свой вызов
  // по id (chat-mcp.mjs).
  const toolServer = createServer((socket) => {
    let bound = null;
    let queue = Promise.resolve();
    socket.on("error", () => {});
    lineReader(socket, (msg) => {
      if (!bound) {
        bound = bindSecret(msg.hello);
        if (!bound) { log.warn("отклонено подключение с неизвестным секретом"); socket.destroy(); }
        return;
      }
      const run = () => callTool(bound, msg.tool, msg.args ?? {}).catch((e) => {
        // Подробности сбоя (слова программы печати, pdf-render.mjs) — журналу, не агенту: в них пути компьютера.
        if (e.details) log.warn(`${msg.tool}: ${e.message}\n${e.details}`);
        return { error: e.message };
      }).then((answer) => {
        if (!socket.destroyed) socket.write(`${JSON.stringify({ id: msg.id, ...answer })}\n`);
      });
      // Сбой одного вызова не останавливает очередь: следующие идут дальше.
      const settled = () => run().catch((e) => log.warn(`ответ инструмента ${msg.tool} не отдан: ${e.message}`));
      if (msg.tool === "permission") void settled();
      else queue = queue.then(settled);
    });
  });

  function bindSecret(secret) {
    if (typeof secret !== "string" || !/^[0-9a-f]{64}$/.test(secret)) return null;
    for (const [s, binding] of bySecret) {
      if (timingSafeEqual(Buffer.from(s), Buffer.from(secret))) return binding;
    }
    return null;
  }

  async function callTool(binding, tool, args) {
    const c = chats.get(binding.key);
    // Секрет живёт, пока жив процесс, которому он выдан: после сна, перезапуска или
    // сброса контекста старый MCP-процесс ничего не может.
    if (!c || c.generation !== binding.generation || !c.proc) return { error: "сессия этого чата уже закрыта" };
    if (!(await c.proc.waitVerified())) {
      if (tool === "permission") return { text: JSON.stringify({ behavior: "deny", message: "сессия чата не прошла самопроверку" }) };
      return { error: "сессия чата не прошла самопроверку — отправка закрыта" };
    }
    if (tool === "permission") return relay.request({ key: binding.key, label: labels.get(binding.key), profile: profileFor(binding.key, { ownerId, profiles: profiles() }), args });
    const key = binding.key;
    const chat = store.readChat(key);
    const access = loadAccess();
    if (!chat || !chatAllowed(access, chat.chatId)) return { error: "этот чат больше не допущен (access.json)" };
    if (OWNER_TOOLS.includes(tool)) return ownerTool(key, tool, args);
    // Действие с компьютером выполняет MCP-процесс сессии, но только после этого «да».
    if (tool === "computer_gate" || tool === "computer_stopped" || tool === "computer_news") {
      if (!ownerKey || key !== ownerKey) return { error: "управление компьютером — только в личке владельца" };
      const st = computerState(key);
      if (tool === "computer_news") return { text: chatNewsText(computerNews(st, store.queued(key).filter((i) => !c.sent.has(i.file)))) };
      return computerGateStep(st, tool, Date.now(), args);
    }
    const owned = store.owned(key);
    const ownMessage = (id) => id !== undefined && id !== null && owned.messages.includes(String(id));
    switch (tool) {
      case "reply":
        return reply(c, key, chat, access, args, ownMessage);
      case "react": {
        if (!c.turnAnswerable) return { error: "в этом ходе нет сообщений, адресованных тебе" };
        if (!ownMessage(args.message_id)) return { error: "message_id — не сообщение этого чата" };
        await tg.call("setMessageReaction", { chat_id: chat.chatId, message_id: Number(args.message_id), reaction: reactionOf(args.emoji) });
        c.turnDelivered = true;
        return { text: "reacted" };
      }
      case "send_poll": {
        if (!c.turnAnswerable) return { error: "в этом ходе нет сообщений, адресованных тебе" };
        let poll;
        try { poll = pollPayload(args); } catch (err) { return { error: err.message }; }
        const limitCheck = loop.checkReply(key);
        if (!limitCheck.ok) return { error: limitCheck.reason };
        let r;
        try { r = await tg.call("sendPoll", { chat_id: chat.chatId, ...poll }); } catch (err) {
          if (!telegramNotSent(err)) loop.noteReply(key);
          return { error: partialReplyText(panelT, [], err) };
        }
        loop.noteReply(key);
        store.addOwned(key, { messages: [r.message_id] });
        c.turnDelivered = true;
        if (chat.kind === "grp") addressing.noteOwnReply(key);
        store.appendHistory(key, { id: String(r.message_id), ts: new Date().toISOString(), user: `@${botUsername} (ты)`, text: `[опрос] ${poll.question}`.slice(0, 600) });
        return { text: pollSentText(r.message_id) };
      }
      case "stop_poll": {
        if (!ownMessage(args.message_id) || !chatLog.message(chat.chatId, args.message_id)?.mine) return { error: "message_id — не твоё сообщение в этом чате" };
        const poll = await tg.call("stopPoll", { chat_id: chat.chatId, message_id: Number(args.message_id) });
        return { text: pollResultText(poll) };
      }
      case "edit_message": {
        if (!ownMessage(args.message_id)) return { error: "message_id — не сообщение этого чата" };
        // Подпись к фото или файлу и откат разметки к обычному тексту — как у моста Codex.
        const r = await editOwnMessage((method, payload) => tg.call(method, payload), {
          chatId: chat.chatId, messageId: Number(args.message_id), text: String(args.text ?? ""),
          parseMode: args.format === "markdownv2" ? "MarkdownV2" : undefined,
        });
        c.turnDelivered = true;
        return { text: `edited (id: ${typeof r === "object" ? r.message_id : args.message_id})` };
      }
      case "download_attachment": {
        const fileId = String(args.file_id ?? "");
        if (!owned.files.some((f) => f.file_id === fileId)) return { error: "file_id — не вложение этого чата" };
        return { text: await downloadInto(key, fileId) };
      }
      case "chat_history": {
        // Чат — только свой: номер чата роутер берёт из канала, а не из аргументов.
        if (!args.message_id) return { text: chatLog.page(chat.chatId, args) };
        const opened = await chatLog.open(chat.chatId, args.message_id, {
          inbox: store.paths(key).inbox, ffmpeg: spec.ffmpeg, ffprobe: spec.ffprobe,
          download: async (fileId) => {
            const file = await tg.call("getFile", { file_id: fileId });
            if (!file.file_path) throw new Error("Telegram не вернул file_path — файл мог устареть");
            return { bytes: await tg.download(file.file_path), filePath: file.file_path };
          },
        });
        return { text: opened.text };
      }
      case "make_pdf": {
        // HTML читается так же, как исходящий файл (те же корни и запреты), а PDF ложится
        // только в папку файлов этого чата, новым файлом (pdf-render.mjs renderPdfInto).
        const snap = await snapshotFor(key, String(args.html_file ?? ""));
        assertHtmlFile(snap.fileName);
        return { text: await renderPdfInto(snap.bytes, store.paths(key).outbox, pdfTitle(args.name, snap.fileName), { browser: spec.browser }) };
      }
      case "run":
        return { error: sandboxMissing() };
      default:
        return { error: `неизвестный инструмент ${tool}` };
    }
  }

  // Данные агента для владельца: только из его лички. Чат определяет канал вызова, а не
  // модель, поэтому другой чат этих данных не получит, что бы ни написали в нём.
  function ownerTool(key, tool, args) {
    if (!ownerKey || key !== ownerKey) return { error: OWNER_ONLY_TEXT };
    const projectsRoot = claudeProjectsRoot(env);
    if (tool === "owner_chats") {
      return { text: listChats(store, {
        labelOf: (k) => labels.get(k) ?? "", profileOf: (k) => profileFor(k, { ownerId, profiles: profiles() }), ownerKey,
        hasShared: Boolean(findTranscript(projectsRoot, readSharedSessionId())),
      }) };
    }
    const chat = String(args.chat ?? "");
    if (chat === "shared") return { text: sharedHistory({ projectsRoot, sessionId: readSharedSessionId(), limit: args.limit }) };
    if (!isChatKey(chat) || !store.listKeys().includes(chat)) return { error: noChatText(chat) };
    return { text: chatHistory(store, chat, { limit: args.limit }) };
  }

  // Исходящий файл: путь проверяется по настоящему пути (junction и ссылки раскрыты) и
  // уходит неизменяемым снимком байтов. Каталоги состояния агента и консоли закрыты
  // всем, кроме своих inbox/outbox/memory; ограниченному чату — всё, кроме папок проекта.
  async function snapshotFor(key, file) {
    const p = store.paths(key);
    const own = [p.inbox, p.outbox, p.memory].map((path) => ({ base: stateDir, path }));
    const profile = profileFor(key, { ownerId, profiles: profiles() });
    // Личке владельца — любой локальный диск, но не сетевой путь: обращаться к нему нельзя.
    const disk = profile === "full" ? localDiskRoot(resolve(String(file))) : null;
    // Чату не владельца — без файлов-секретов (те же, что закрыты ему для Read), и в своих папках.
    return snapshotAgentFile(file, {
      own, roots: disk ? [disk] : [workDir, ...(spec.dataDir ? [spec.dataDir] : [])],
      forbidden: [stateDir, consoleHome], secrets: profile === "full" ? SECRETS.off : SECRETS.everywhere,
    });
  }

  async function downloadInto(key, fileId) {
    const file = await tg.call("getFile", { file_id: fileId });
    if (!file.file_path) throw new Error("Telegram не вернул file_path — файл мог устареть");
    const bytes = await tg.download(file.file_path);
    const rawExt = file.file_path.includes(".") ? file.file_path.split(".").pop() : "bin";
    const ext = rawExt.replace(/[^a-zA-Z0-9]/g, "") || "bin";
    const unique = String(file.file_unique_id ?? "").replace(/[^a-zA-Z0-9_-]/g, "") || "dl";
    const path = join(store.paths(key).inbox, `${Date.now()}-${unique}.${ext}`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
    return path;
  }

  const { reply } = createReply(router, { snapshotFor });

  return { pipeName, toolServer, snapshotFor, downloadInto };
}
