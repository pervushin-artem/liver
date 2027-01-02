// Вопросы человеку в терминале: строка за строкой, секреты — без показа на экране. Не readline/promises: его
// question теряет строки, пришедшие между вопросами, а настройку проверяют и без терминала.

import { createInterface } from "node:readline";
import { Writable } from "node:stream";

/** { ask(вопрос, { hidden }), aside(дело), close() }. Ввод кончился — ask бросает ошибку с code "closed". */
export function createAsk({ input = process.stdin, output = process.stdout } = {}) {
  const lines = [];
  let waiting = null;
  let hidden = false;
  let over = false;
  let rl = null;
  // Набранное печатает readline: пока спрашивается секрет, его печать не доходит до экрана.
  const screen = new Writable({ write(chunk, _encoding, done) { if (!hidden) output.write(chunk); done(); } });

  function open() {
    const own = createInterface({ input, output: screen, terminal: Boolean(input.isTTY), historySize: 0 });
    rl = own;
    own.on("line", (line) => { if (waiting) { const next = waiting; waiting = null; next.done(line); } else lines.push(line); });
    // Ctrl+C в терминале: readline закрывается, и ждущий вопрос заканчивается отказом.
    own.on("close", () => { if (rl !== own) return; over = true; waiting?.fail(closed()); waiting = null; });
  }
  const closed = () => Object.assign(new Error("input closed"), { code: "closed" });
  open();

  return {
    async ask(question, { hidden: secret = false } = {}) {
      output.write(question);
      rl?.setPrompt(question); // при правке строки readline перерисовывает её вместе с вопросом
      if (!lines.length && over) throw closed();
      hidden = secret;
      try {
        const line = lines.length ? lines.shift() : await new Promise((done, fail) => { waiting = { done, fail }; });
        return line.trim();
      } finally {
        hidden = false;
        if (secret) output.write("\n");
      }
    },
    /** Отдать терминал другой программе на время дела. */
    async aside(work) {
      const own = rl;
      rl = null;
      own.close();
      try { return await work(); } finally { if (!over) open(); }
    },
    close() { const own = rl; rl = null; own?.close(); },
  };
}
