// Командная строка процесса: что в ней запущено. Спрашивают reap-targets.mjs — служба ли это панели
// или лаунчер агента — и agent-search.mjs — чей это лаунчер, мост или роутер. Искать путь по всей строке нельзя: в ней бывает текст роли, папка проекта и
// файл, над которым работает команда (git diff, node --check).
//
// Вид строки один на всех системах — слова в кавычках по правилам Windows (CommandLineToArgvW).
// Windows отдаёт её такой сама; Linux — слова по отдельности, их собирает joinWords; на macOS ps
// отдаёт слова через пробел без кавычек, и границы путей с пробелом восстанавливает quotePaths.

import { existsSync } from "node:fs";

/** Сколько слов macOS от начала строки проверять (программа, флаги, скрипт) и сколько слов бывает в одном пути. */
const HEAD_WORDS = 12;
const PATH_WORDS = 8;

/** Node и всё, что запускает им скрипт: свой Node, системный (в Linux бывает nodejs, node-22, node22), Electron вместо него (programs.mjs, nodeChildEnv). */
const NODE_LIKE = /^(node(js)?[-\d.]*|electron|liver)$/;
const POWERSHELL_LIKE = /^(powershell|pwsh)$/;
/** Флаги Node, у которых значение — следующим словом. */
const NODE_VALUE_FLAGS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--input-type", "--title"]);
/** С ними Node скрипт не исполняет: код в строке, проверка синтаксиса, прогон тестов. */
const NODE_NO_SCRIPT = /^(-e|--eval|-p|--print|-pe|-c|--check|--test|--run|-)(=|$)/;
/** Параметры powershell.exe со значением до -File; имена можно сокращать. */
const PS_VALUE_FLAGS = /^[-/](ex|ep|w|v|inp|if|o|of|config|ps)/i;
const PS_FILE = /^[-/]f(i(le?)?)?$/i;

/** Слово в кавычках: обратные косые перед кавычкой и в конце удвоены — иначе они съели бы кавычку. */
export const quoted = (word) => `"${word.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
const quoteWord = (word) => (word && !/[\s"]/.test(word) ? word : quoted(word));

/** Слова процесса → командная строка, которую words разберёт обратно. */
export const joinWords = (words) => words.map(quoteWord).join(" ");

/**
 * Строка ps на macOS: путь с пробелом — в кавычки. Где он кончается, знает только диск: берётся самое
 * длинное продолжение, по которому что-то лежит. Дальше начала строки программы и скрипта нет.
 */
export function quotePaths(command, exists = existsSync) {
  const parts = command.split(" ");
  const out = [];
  let at = 0;
  for (; at < parts.length && out.length < HEAD_WORDS; at++) {
    let path = parts[at];
    if (path.startsWith("/")) {
      let joined = path;
      for (let next = at + 1; next < parts.length && next < at + PATH_WORDS && !/^(-\S|\/)/.test(parts[next]); next++) {
        joined += ` ${parts[next]}`;
        if (exists(joined)) path = joined;
      }
      at += path.split(" ").length - 1;
    }
    out.push(path === parts[at] ? path : quoteWord(path));
  }
  return [...out, ...parts.slice(at)].join(" ");
}

/** Слова командной строки по одному: до текста роли разбор обычно не доходит. */
export function* words(command) {
  const text = String(command ?? "");
  // Программа с пробелом в пути и без кавычек — Windows такое запускает.
  let at = (/^[a-z]:[^":]*?\.(?:exe|com)(?=\s|$)/i.exec(text) ?? [""])[0].length;
  if (at) yield text.slice(0, at);
  while (at < text.length) {
    while (/\s/.test(text[at] ?? "")) at++;
    if (at >= text.length) return;
    let word = "";
    let quoted = false;
    for (; at < text.length && (quoted || !/\s/.test(text[at])); at++) {
      if (text[at] === '"') { quoted = !quoted; continue; }
      if (text[at] !== "\\") { word += text[at]; continue; }
      let end = at;
      while (text[end] === "\\") end++;
      const slashes = end - at;
      const escaped = text[end] === '"' && slashes % 2 === 1;
      word += "\\".repeat(text[end] === '"' ? slashes >> 1 : slashes) + (escaped ? '"' : "");
      at = escaped ? end : end - 1;
    }
    yield word;
  }
}

/** Скрипт среди слов после программы name; не запущен скрипт — "". */
function scriptOf(name, rest) {
  const next = () => rest.next().value ?? "";
  for (let word = next(); word; word = next()) {
    if (POWERSHELL_LIKE.test(name)) {
      if (PS_FILE.test(word)) return next();
      if (!/^[-/]/.test(word) || /^[-/](c|e(c|n|$))/i.test(word) && !PS_VALUE_FLAGS.test(word)) return "";
      if (PS_VALUE_FLAGS.test(word)) next();
    } else if (NODE_LIKE.test(name)) {
      if (NODE_NO_SCRIPT.test(word)) return "";
      if (word === "--") return next();
      if (!word.startsWith("-")) return word;
      if (NODE_VALUE_FLAGS.has(word)) next();
    } else return "";
  }
  return "";
}

/** Путь через «/» и без косых в конце. */
export const slashed = (path) => path.replaceAll("\\", "/").replace(/(.)\/+$/, "$1");

/**
 * Что запущено: program — программа, script — её скрипт (Node, PowerShell) или "", args — слова за ним,
 * не больше limit. Пути program и script — через «/», args — как есть.
 */
export function launchOf(command, limit) {
  const rest = words(command);
  const program = slashed(rest.next().value ?? "");
  const name = program.slice(program.lastIndexOf("/") + 1).toLowerCase().replace(/\.exe$/, "");
  const script = slashed(scriptOf(name, rest));
  const args = [];
  while (script && args.length < limit) {
    const { value, done } = rest.next();
    if (done) break;
    args.push(value);
  }
  return { program, script, args };
}

/** То же с одним словом за скриптом: first — оно или "". */
export function launchedBy(command) {
  const { program, script, args: [first = ""] } = launchOf(command, 1);
  return { program, script, first };
}
