// Запрос разрешения человеческими словами (console-core/permission-summary.mjs): что агент
// хочет сделать и почему спрашивает — из имени инструмента и его входа, без английского
// описания инструмента. Та же функция вшивается в плагин и работает в роутере чатов.

import assert from "node:assert/strict";
import test from "node:test";

import { describePermission } from "../console-core/permission-summary.mjs";
import { translator } from "../console-core/i18n.mjs";
import { clipText } from "../console-core/telegram-text.mjs";

const ru = translator("ru");
const t = (key, params) => ru(`permission.${key}`, params);
const say = (tool, input, dirs = ["C:/Users/user/Desktop/proj"]) => describePermission(tool, typeof input === "string" ? input : JSON.stringify(input), dirs, t, clipText);

test("действие — словами, по инструменту", () => {
  assert.equal(say("Bash", { command: "git push", description: "Push the branch" }).action, "выполнить команду «git push»");
  assert.equal(say("PowerShell", { command: "Get-ChildItem" }).reason, ru("permission.why_command"));
  assert.equal(say("Read", { file_path: "notes.md" }).action, "прочитать файл notes.md");
  assert.equal(say("Write", { file_path: "C:/Users/user/Desktop/proj/x.txt", content: "…" }).reason, ru("permission.why_edit"));
  assert.equal(say("Edit", { file_path: "a.js" }).action, "изменить файл a.js");
  assert.equal(say("Grep", { pattern: "TODO" }).action, "найти текст «TODO» в рабочей папке");
  assert.equal(say("Glob", { pattern: "**/*.md", path: "docs" }).action, "найти файлы «**/*.md» в docs");
  assert.equal(say("WebFetch", { url: "https://example.org" }).reason, ru("permission.why_network"));
  assert.equal(say("WebSearch", { query: "погода" }).action, "поискать в интернете «погода»");
  assert.equal(say("mcp__plugin_telegram_telegram__reply", {}).action, "действие «reply» подключения «telegram»");
  assert.equal(say("mcp__computer__computer_click", {}).action, "действие «computer_click» подключения «computer»");
  assert.equal(say("Frobnicate", {}).action, "действие Frobnicate");
});

test("путь вне папок агента — причина вопроса; регистр и косые черты Windows не мешают", () => {
  const out = say("Grep", { pattern: "x", path: "C:\\Users\\user\\AppData\\Local\\Temp\\wt" });
  assert.equal(out.reason, ru("permission.why_outside", { path: "C:\\Users\\user\\AppData\\Local\\Temp\\wt", dir: "C:/Users/user/Desktop/proj" }));
  assert.equal(say("Read", { file_path: "c:\\users\\USER\\desktop\\PROJ\\src\\a.js" }).reason, ru("permission.why_rules"), "внутри проекта");
  assert.equal(say("Read", { file_path: "C:/Users/user/Desktop/proj-old/a.js" }).reason, ru("permission.why_outside", { path: "C:/Users/user/Desktop/proj-old/a.js", dir: "C:/Users/user/Desktop/proj" }), "соседняя папка с тем же началом — вне");
  assert.equal(say("Read", { file_path: "/srv/data/a" }, ["/home/u/proj", "/srv/data"]).reason, ru("permission.why_rules"), "папка данных — своя");
  assert.equal(say("Read", { file_path: "a.js" }).reason, ru("permission.why_rules"), "относительный путь — в рабочей папке");
});

test("обрезанный вход и мусор не ломают описание", () => {
  assert.equal(say("Bash", '{"command":"rm -rf build && npm run lo').action, "выполнить команду «rm -rf build && npm run lo»");
  assert.equal(say("Read", '{"file_path":"C:\\\\x\\\\y.txt","lim').action, "прочитать файл C:\\x\\y.txt");
  assert.equal(say("Bash", "не JSON").action, "выполнить команду «»");
  assert.equal(say(undefined, undefined, undefined).action, "действие ");
  const long = say("Bash", { command: "x".repeat(1000) }).action;
  assert.ok(long.length < 330 && long.includes("…"), "длинная команда сокращена");
  // Обрезка — по границе графемы: эмодзи на границе не рвётся (Telegram отклонил бы вопрос).
  const emoji = say("Bash", { command: "x".repeat(298) + "😀".repeat(5) }).action;
  assert.doesNotMatch(emoji, /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/, "нет половины пары суррогатов");
  assert.match(emoji, /x…»$/);
});

test("английский словарь — те же ключи", () => {
  const en = translator("en");
  const out = describePermission("Grep", JSON.stringify({ pattern: "a", path: "/tmp/x" }), ["/home/u/p"], (k, p) => en(`permission.${k}`, p), clipText);
  assert.equal(out.action, "search for “a” in /tmp/x");
  assert.match(out.reason, /outside the agent's project folder/);
});

test("функция самодостаточна: её текст вшивается в плагин и работает сам по себе", () => {
  const source = describePermission.toString();
  const fn = new Function(`return (${source})`)();
  assert.deepEqual(fn("Read", '{"file_path":"a"}', [], t, clipText), say("Read", { file_path: "a" }));
});
