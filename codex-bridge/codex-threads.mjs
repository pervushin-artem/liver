// Поток Codex слота чата: продолжить (thread/resume), ветка после обрыва (thread/fork) или новый (thread/start) с переносом переписки; нынешние указания в продолженном потоке; самопроверка потока гостя.
import { translator } from "../console-core/i18n.mjs";
import { late } from "../console-core/wiring.mjs";
import { formatError } from "./bridge-util.mjs";
import { SHARED_SLOT, THREAD_FIELDS, retireThreads } from "./chat-slots.mjs";
import { PERMISSION_PROFILE_ID } from "./sandbox-profile.mjs";
import { carryOverText, readPreviousDialogue, withoutCutMessage } from "./thread-carryover.mjs";

// Ход, чей turn/start ушёл, а ответа с номером не пришло: в записи потока — вместо номера.
export const UNNUMBERED_TURN = "unknown";

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createCodexThreads(bridge) {
  const {
    approvalPolicy, chatStatus, developerInstructions, instructionsFingerprint, permissions,
    runtime, sandbox, slots, state, workspace,
  } = bridge;
  const { localNoticeError, restrictedThreadConfig, rpc, turnModel } = late(bridge, "мост Codex");

  /**
   * Инструкции в продолженном потоке — нынешние: изменились с прошлого раза — дописать их в
   * разговор. Он остаётся тем же, а после сжатия Codex берёт новые уже сам (исполнением, 0.166).
   * Не дописались — уйдут с первым сообщением: работать молча по старой роли агент не должен.
   */
  async function applyInstructions(slot, request = rpc) {
    const record = slot.record;
    // Ограниченный профиль «сессии на чат» — свои указания и свой отпечаток.
    const fingerprint = slot.limited?.fingerprint ?? instructionsFingerprint;
    if (record.instructionsFingerprint === fingerprint) return;
    const text = translator("ru")("codex.instructions.updated", { text: slot.limited?.instructions ?? developerInstructions });
    try {
      await request("thread/inject_items", { threadId: slot.threadId, items: [{ type: "message", role: "developer", content: [{ type: "input_text", text }] }] });
      console.log("[Codex] Указания агента изменились: новые дописаны в тот же разговор");
    } catch (error) {
      console.warn(`[Codex] Новые указания уйдут с первым сообщением: ${formatError(error)}`);
      record.carryOver = [text, record.carryOver].filter(Boolean).join("\n\n");
    }
    record.instructionsFingerprint = fingerprint;
  }

  /**
   * Самопроверка потока гостя: ответ thread/start, resume и fork называет песочницу потока, и у
   * ограниченного чата она должна быть «только чтение». Иначе поток не берётся: чат помечается
   * isolation-blocked (slot.blocked), его ходы отклоняются до «Перезапустить» в панели, а поток
   * отписывается. Команды и картинки гостю выключает config потока: его app-server сам не помнит,
   * поэтому мост передаёт его при каждом start, resume и fork (проверено исполнением, B10).
   */
  async function checkGuestThread(slot, response, how, request = rpc) {
    if (!slot.limited) return;
    const type = response?.sandbox?.type ?? null;
    if (type === "readOnly") return;
    slot.blocked = `sandbox:${type ?? "none"}`;
    console.error(`[изоляция] ${slot.key}: поток после ${how} — песочница ${type ?? "не названа"}, а не «только чтение»: чат закрыт до «Перезапустить»`);
    const threadId = response?.thread?.id;
    if (threadId) await request("thread/unsubscribe", { threadId }).catch(() => {}); // поток и так не берётся
    // Новый поток (start, fork) не берётся, но его запись на диске — этого агента.
    if (threadId && threadId !== slot.record.threadId) retireThreads(state, [threadId]);
    slot.threadId = null;
    chatStatus?.write();
    throw localNoticeError("codex.chat.blocked");
  }

  /**
   * Поток слота: прежний (resume), ветка после обрыва (fork) или новый (start). request — запросы
   * app-server: обычно rpc, при подъёме — поднимающегося (ходам он ещё не виден).
   *
   * Запись потока (поля THREAD_FIELDS) меняется, только если всё удалось: не удалось на любом шаге
   * (app-server завершился, не ответил, отказал) — запись возвращается как была, а созданный по пути
   * поток (ветка, новый) остаётся агенту (retireThreads). Иначе обрыв между шагами оставил бы
   * запись без потока или с пустым новым, и разговор после подъёма пропал бы молча.
   */
  async function initializeCodexThread(slot, request = rpc) {
    const record = slot.record;
    const before = Object.fromEntries(THREAD_FIELDS.map((field) => [field, record[field]]));
    const created = [];
    try {
      await openCodexThread(slot, request, created);
    } catch (error) {
      Object.assign(record, before);
      slot.threadId = null;
      retireThreads(state, created);
      throw error;
    }
  }

  async function openCodexThread(slot, request, created) {
    const record = slot.record;
    // Оборванный ход без номера (turn/start ушёл, ответа не было): его сообщение ждёт в очереди и
    // уйдёт снова — в перенос переписки оно не берётся, иначе агент увидел бы его дважды.
    const cutUnnumbered = record.activeTurnId === UNNUMBERED_TURN;
    // Профиль изоляции и sandbox взаимоисключающие (схема app-server): с профилем
    // песочницу задаёт он, без него — прежний режим из реестра/agent.json.
    // Ограниченный профиль «сессии на чат» (slot.limited): только чтение, свой канал инструментов,
    // без команд и просмотра картинок (B8), свои указания.
    const common = {
      model: turnModel(),
      cwd: workspace,
      approvalPolicy,
      ...(slot.limited ? { sandbox: "read-only" } : permissions ? { permissions: PERMISSION_PROFILE_ID } : { sandbox }),
      developerInstructions: slot.limited?.instructions ?? developerInstructions,
      config: slot.limited ? restrictedThreadConfig() : runtime.panelServer.config,
    };
    // Профиль чата сменился (chats.json одобрен или отозван): поток прежнего профиля помнит свой
    // набор инструментов и права — чат начинается с чистого листа, без переноса.
    // Ограниченному чату — только поток, начатый ограниченным: поток без отметки профиля не берётся.
    const profileChanged = slot.key !== SHARED_SLOT && record.threadId && slot.profile
      && (slot.limited ? record.profile !== slot.profile : record.profile && record.profile !== slot.profile);
    if (profileChanged) {
      console.warn(`[Codex] ${slot.key}: профиль чата ${record.profile ?? "—"} → ${slot.profile}, разговор начинается заново`);
      retireThreads(state, [record.previousThreadId]);
      record.previousThreadId = record.threadId;
      record.threadId = null;
      record.activeTurnId = null;
      record.lastCompletedTurnId = null;
      record.carryOver = null;
    }

    // Новый поток вместо прежнего (кроме /new): переписку переносим в него (thread-carryover.mjs).
    let carryFrom = null;
    if (record.threadId && record.activeTurnId) {
      console.warn(`[Codex] Предыдущий процесс оборвался во время turn ${record.activeTurnId}.`);
      if (record.lastCompletedTurnId) {
        try {
          const recovered = await request("thread/fork", {
            threadId: record.threadId,
            lastTurnId: record.lastCompletedTurnId,
            ...common,
          });
          created.push(recovered?.thread?.id);
          await checkGuestThread(slot, recovered, "thread/fork", request);
          record.previousThreadId = record.threadId;
          slot.threadId = recovered.thread.id;
          record.threadId = slot.threadId;
          record.activeTurnId = null;
          // Ветка обрезана по последнему целому ходу: указания, дописанные после него, в неё не
          // попали. Дописать всегда — повтор безвреден, а старая роль нет.
          record.instructionsFingerprint = null;
          await applyInstructions(slot, request);
          await slots.save(slot);
          console.log(`[Codex] История восстановлена до последнего завершённого turn; новый thread ${slot.threadId}`);
          return;
        } catch (error) {
          // app-server завершился или не ответил — ветку не отвергли: запись потока не трогаем,
          // после подъёма она попробует снова (иначе разговор подменился бы новым молча).
          // Ветка взята, а thread.json не записался (noted) — это не «ветку отвергли»: новый
          // поток вместо неё подменил бы разговор; откат записи — в initializeCodexThread.
          if (slot.blocked || error?.appServerKind || error?.noted) throw error;
          console.warn(`[Codex] Не удалось создать безопасную ветку истории: ${formatError(error)}`);
        }
      }
      record.previousThreadId = record.threadId;
      carryFrom = record.threadId;
      record.threadId = null;
      record.activeTurnId = null;
    }

    if (record.threadId) {
      try {
        const resumed = await request("thread/resume", {
          threadId: record.threadId,
          ...common,
        });
        await checkGuestThread(slot, resumed, "thread/resume", request);
        slot.threadId = resumed.thread.id;
        await applyInstructions(slot, request);
        await slots.save(slot);
        console.log(`[Codex] Продолжен thread ${slot.threadId}`);
        return;
      } catch (error) {
        // Поток продолжен, а thread.json не записался (noted): не начинать вместо него новый.
        if (slot.blocked || error?.appServerKind || error?.noted) throw error;
        console.warn(`[Codex] Не удалось продолжить прежний thread: ${formatError(error)}`);
        record.previousThreadId = record.threadId;
        carryFrom = record.threadId;
      }
    }

    const started = await request("thread/start", {
      ...common,
      serviceName: "telegram_codex_bridge",
    });
    created.push(started?.thread?.id);
    await checkGuestThread(slot, started, "thread/start", request);
    slot.threadId = started.thread.id;
    record.threadId = slot.threadId;
    record.initialized = true;
    record.instructionsFingerprint = slot.limited?.fingerprint ?? instructionsFingerprint;
    if (slot.profile && slot.key !== SHARED_SLOT) record.profile = slot.profile;
    if (carryFrom) {
      // readPreviousDialogue сбой чтения прощает (переносить нечего), а app-server, завершившийся
      // или не ответивший, — нет: после подъёма переписка прочитается, а пустой перенос её потерял бы.
      let down = null;
      // Уже не ответил — запасной запрос не шлётся: ещё 120 с ожидания и второй отказ подряд.
      const reading = (method, params) => (down ? Promise.reject(down) : request(method, params)).catch((error) => { if (error?.appServerKind) down ??= error; throw error; });
      const entries = await readPreviousDialogue(reading, carryFrom);
      if (down) throw down;
      record.carryOver = carryOverText(cutUnnumbered ? withoutCutMessage(entries) : entries);
      if (record.carryOver) console.log(`[Codex] Переписка прежнего thread (${entries.length} реплик) уйдёт агенту с первым сообщением`);
    }
    await slots.save(slot);
    console.log(`[Codex] Создан thread ${slot.threadId}`);
  }

  return {
    initializeCodexThread,
  };
}
