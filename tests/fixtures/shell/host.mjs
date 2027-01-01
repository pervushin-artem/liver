// Решения для проверки окна своей оболочки (tests/test-shell-window.mjs): настоящие ответы
// shell/answers.mjs, но вместо панели — страница теста, а браузер владельца не открывается.
// SHELL_TEST_LINK=<файл> — ссылка входа; файла нет — вход не удался. Ссылки наружу — строками
// в SHELL_TEST_OPENED=<файл>; для no-browser.example браузера «нет». Появился файл SHELL_TEST_UPDATED —
// панель обновилась до другого протокола.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

import * as host from "../../../shell/answers.mjs";

const question = process.argv[2];
const lines = createInterface({ input: process.stdin });
const input = JSON.parse(await new Promise((done) => lines.once("line", done)));
const answers = {
  // Страница окна в трее отпускается через 3 с, а не через полминуты.
  start: () => ({ ...host.start(input), releaseAfterMs: 3000 }),
  login: () => host.login(input, { link: async () => readFileSync(process.env.SHELL_TEST_LINK, "utf8") }),
  navigate: () => host.navigate(input, { open: async (url) => (new URL(url).hostname === "no-browser.example" ? false : appendFileSync(process.env.SHELL_TEST_OPENED, `${url}\n`)) }),
  // Три промаха подряд — как у программы, но без пауз по пять секунд.
  guard: () => host.guard(input, { lines, stopped: () => false, delay: () => 200 }),
};
const updated = existsSync(process.env.SHELL_TEST_UPDATED ?? "");
const reply = updated ? { do: "mismatch", protocol: 99 } : await (answers[question]?.() ?? host[question](input));
process.stdout.write(`${JSON.stringify(reply)}\n`, () => process.exit(0));
