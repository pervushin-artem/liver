// Команды панели чатам («Остановить», «Перезапустить», «Начать заново», «Снять паузу») — файлы
// chats/<ключ>/control/*.json. Кладут их служба (console-core/service/commands.mjs, chatControl) и
// супервизор Windows (panel/supervisor-actions.ps1, Send-ChatControl), забирают роутер чатов Claude
// (claude-router/router-queue.mjs) и мост Codex (codex-bridge/chat-sessions.mjs) — этим модулем.
//
// Спрашивают о командах каждый обход, а приходят они редко: вместо чтения папок — одно обращение на
// чат, время изменения папки. Оно меняется, когда в папку кладут файл. Папка читается, только если
// время другое или совсем свежее (точность часов диска — до 2 с: команда, легшая сразу после
// чтения, могла времени не сменить), и на всякий случай — раз в recheckMs.
import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { readJsonOptional } from "./fsutil.mjs";

const ACTIONS = ["stop", "restart", "reset-context", "resume-loop"];
const SETTLED_MS = 2_000;

/** dirOf(key) — папка control чата; log(text) — строка в журнал; recheckMs — страховочное чтение. */
export function createChatControls({ dirOf, log = () => {}, recheckMs = 30_000, now = Date.now }) {
  const read = new Map();    // ключ → { mtime, at }: папка прочитана и пуста
  const told = new Set();    // файлы и папки, о сбое которых уже сказано
  const sayOnce = (path, text) => { if (!told.has(path)) log(text); told.add(path); };

  function takeFrom(key, dir, out) {
    let left = false;
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
      const path = join(dir, name);
      let command = null;
      try {
        try { command = readJsonOptional(path); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
        // Файл удаляется до исполнения: повтор команды после сбоя хуже пропуска.
        rmSync(path, { force: true });
        told.delete(path);
      } catch (error) {
        // Файл держит, например, антивирус: команда остаётся на следующий обход.
        left = true;
        sayOnce(path, `чат ${key}: команда панели ${name} пока не читается (${error.code ?? error.message})`);
        continue;
      }
      if (!ACTIONS.includes(command?.action)) { log(`чат ${key}: команда панели не разобрана (${name})`); continue; }
      out.push({ key, action: command.action, at: typeof command.at === "string" ? command.at : null });
    }
    return left;
  }

  return {
    /**
     * Забрать команды чатов keys: [{ key, action, at }], у каждого чата — по порядку имён файлов (они
     * начинаются со времени). Сбой одного чата — строка в журнал, остальные команды отдаются.
     */
    take(keys) {
      const out = [];
      for (const key of keys) {
        const dir = dirOf(key);
        try {
          const at = now();
          // Время — до чтения: положенное во время чтения меняет его ещё раз.
          const mtime = statSync(dir, { throwIfNoEntry: false })?.mtimeMs;
          if (mtime === undefined) { read.delete(key); continue; }
          const last = read.get(key);
          if (last?.mtime === mtime && at - last.at < recheckMs) continue;
          read.delete(key);
          if (!takeFrom(key, dir, out) && at - mtime > SETTLED_MS) read.set(key, { mtime, at });
          told.delete(dir);
        } catch (error) { sayOnce(dir, `чат ${key}: команды панели не прочитаны (${error.code ?? error.message})`); }
      }
      return out;
    },
  };
}
