// Ничего из Liver и его тестов не открывает окон на экране владельца (28.12.2026: у
// владельца мелькнуло окно консоли, пока в фоне шли тесты и работала панель).
//
// Почему мелькает. На Windows консольная программа, запущенная процессом без своей
// консоли (Electron, сервер панели, скрытая служба, отсоединённый detached-процесс),
// получает НОВОЕ видимое окно консоли. Окна нет, только если запуск это запрещает:
//   Node — windowsHide: true;
//   Start-Process — -WindowStyle Hidden (или -NoNewWindow);
//   ProcessStartInfo — UseShellExecute = $false и CreateNoWindow = $true.
// Поэтому правило — для КАЖДОГО запуска, а не «где родитель без консоли»: кто чей
// родитель, меняется от правки к правке.
//
// Тест читает весь код и тесты (git ls-files: .mjs, .js, .cjs, .ts, .ps1, .psm1) и
// находит запуски без скрытия. Исключения — только окна, которые владелец открывает сам;
// каждое с причиной в списках ниже. Неиспользованное исключение — тоже красный тест.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

/** Запуски Node без windowsHide: true, которым окно нужно. call — кусок текста вызова. */
const NODE_WINDOWS = [
  { file: "console-core/accounts.mjs", call: '"/c", "start"', why: "окно входа в Claude (claude auth login): открывается, когда владелец нажал «Подключить»" },
  { file: "web-panel/open.mjs", call: "electronBinary(dir, platform)", why: "окно самой программы Liver: его открывает владелец значком; скрытие спрятало бы и первое окно программы" },
  { file: "tools/check-package.mjs", call: '"/usr/bin/liver"', why: "проверка установленного пакета, только на машине GitHub: открывает Liver, как значок, и снимает экран" },
  { file: "tools/check-package.mjs", call: "LIVER_CAPTURE", why: "проверка установленного пакета, только на машине GitHub: открывает Liver, как значок, и снимает его окно" },
];

/** Окна PowerShell, которые владелец открывает сам. text — кусок строки запуска. */
const POWERSHELL_WINDOWS = [
  { file: "codex-bridge/setup-token.ps1", text: "Start-Process powershell -ArgumentList '-NoExit'", why: "разовая настройка токена: владелец запускает её сам в своём окне, мост поднимается в своём окне так же" },
  { file: "panel/launch-all.ps1", text: "Start-ScrubbedProcess $terminal.Source", why: "вкладка Windows Terminal: агенты в окнах — режим, выбранный владельцем в «Настройках»" },
  { file: "panel/launch-all.ps1", text: "Start-ScrubbedProcess (Join-Path ([Environment]::SystemDirectory) 'cmd.exe')", why: "cmd без окна (наследует скрытую консоль службы); окно открывает его `start` — агент в режиме «В Windows Terminal», когда wt не запустился" },
  { file: "panel/launch-all.ps1", text: "Start-ScrubbedConsoleProcess 'powershell.exe' $commandLine", why: "то же окно агента в режиме «В Windows Terminal», когда wt не запустился" },
  { file: "tests/Test-AgentConsoleIsolation.ps1", text: "Start-ScrubbedProcess 'powershell.exe' $args", why: "негатив-контроль: потомок наследует консоль самого теста, нового окна нет" },
  { file: "tests/Test-AgentConsoleIsolation.ps1", text: "Start-ScrubbedConsoleProcess 'powershell.exe' $args", why: "проверка настоящего окна агента — только на GitHub (GITHUB_ACTIONS) или с LIVER_TEST_WINDOWS=1" },
];

/** Electron: shell.openExternal и родственники открывают браузер или проводник. */
const SHELL_OPENS = [
  { file: "desktop/main.mjs", count: 2, why: "ссылка наружу, по которой владелец нажал в окне Liver, уходит в его браузер" },
];

const CHILD_FUNCTIONS = ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"];
const PROCESS_STARTERS = ["Start-ScrubbedProcess", "Start-ScrubbedConsoleProcess"];

/**
 * Текст JS, где содержимое комментариев, регулярных выражений и (если strings) строк
 * заменено пробелами той же длины: имя внутри строки — не вызов, переводы строк на месте.
 */
export function codeOnly(text, { strings = true } = {}) {
  const out = text.split("");
  const blank = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== "\n" && out[k] !== "\r") out[k] = " "; };
  const n = text.length;
  const braces = []; // открытые { в каждой ${…} шаблонной строки
  let i = 0;
  let prev = "";
  const template = () => { // i — после ` или }; true — вошли в ${…}
    const start = i;
    while (i < n) {
      if (text[i] === "\\") { i += 2; continue; }
      if (text[i] === "`") { if (strings) blank(start, i); i++; return false; }
      if (text[i] === "$" && text[i + 1] === "{") { if (strings) blank(start, i); i += 2; return true; }
      i++;
    }
    if (strings) blank(start, n);
    return false;
  };
  while (i < n) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") { const e = text.indexOf("\n", i); const end = e < 0 ? n : e; blank(i, end); i = end; continue; }
    if (c === "/" && text[i + 1] === "*") { const e = text.indexOf("*/", i + 2); const end = e < 0 ? n : e + 2; blank(i, end); i = end; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && text[j] !== c && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      if (strings) blank(i + 1, j);
      i = j + 1; prev = "a"; continue;
    }
    if (c === "`") { i++; if (template()) braces.push(0); prev = "a"; continue; }
    if (c === "/" && (prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev) || /(^|[^\w$])(return|typeof|case|in|of|delete|void|throw|new|yield|await)\s*$/.test(text.slice(Math.max(0, i - 12), i)))) {
      let j = i + 1;
      let inClass = false;
      while (j < n && text[j] !== "\n") {
        if (text[j] === "\\") { j += 2; continue; }
        if (text[j] === "[") inClass = true;
        else if (text[j] === "]") inClass = false;
        else if (text[j] === "/" && !inClass) break;
        j++;
      }
      blank(i + 1, j);
      i = j + 1; prev = "a"; continue;
    }
    if (braces.length && c === "{") braces[braces.length - 1]++;
    if (braces.length && c === "}") {
      if (braces[braces.length - 1] === 0) { braces.pop(); i++; if (template()) braces.push(0); prev = "a"; continue; }
      braces[braces.length - 1]--;
    }
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return out.join("");
}

const escape = (s) => s.replace(/[.$]/g, "\\$&");
const lineOf = (text, index) => text.slice(0, index).split("\n").length;

/** Имена, под которыми в файле доступны функции child_process (импорт, псевдоним, promisify, значение по умолчанию). */
function childNames(text, code) {
  const names = new Set();
  const take = (list, separator) => {
    for (const part of list.split(",")) {
      const [name, alias] = part.trim().split(separator).map((s) => s.trim());
      if (CHILD_FUNCTIONS.includes(name)) names.add(alias || name);
    }
  };
  const module = String.raw`\(\s*["'](?:node:)?child_process["']\s*\)`;
  for (const m of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'](?:node:)?child_process["']/g)) take(m[1], /\s+as\s+/);
  for (const m of text.matchAll(new RegExp(String.raw`(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:require|await\s+import)${module}`, "g"))) take(m[1], /\s*:\s*/);
  const spaces = [
    ...text.matchAll(/import\s+(?:\*\s+as\s+)?([\w$]+)\s+from\s*["'](?:node:)?child_process["']/g),
    ...text.matchAll(new RegExp(String.raw`(?:const|let|var)\s+([\w$]+)\s*=\s*(?:require|await\s+import)${module}`, "g")),
  ];
  for (const m of spaces) for (const fn of CHILD_FUNCTIONS) names.add(`${m[1]}.${fn}`);
  for (let grew = true; grew;) {
    grew = false;
    for (const m of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*=(?![=>])\s*(?:promisify\(\s*)?([\w$.]+)(?![\w$.(])/g)) {
      if (names.has(m[2]) && !names.has(m[1])) { names.add(m[1]); grew = true; }
    }
  }
  return names;
}

/** Запуски программ из JS без windowsHide: true — [{ line, call }]. */
export function nodeFindings(text) {
  const code = codeOnly(text);
  const names = childNames(text, code);
  if (!names.size) return { starts: 0, findings: [] };
  const alt = [...names].map(escape).join("|");
  const found = [];
  let starts = 0;
  for (const m of code.matchAll(new RegExp(String.raw`(?<![\w$.])(?:(?:${alt})|promisify\(\s*(?:${alt})\s*\))\s*\(`, "g"))) {
    if (/function\s*$/.test(code.slice(Math.max(0, m.index - 12), m.index))) continue;
    let depth = 0;
    let end = m.index + m[0].length - 1;
    for (; end < code.length; end++) {
      if (code[end] === "(") depth++;
      else if (code[end] === ")" && --depth === 0) break;
    }
    if (/^\s*\{/.test(code.slice(end + 1, end + 40))) continue; // определение метода spawn(…) { … }
    starts++;
    const call = text.slice(m.index, end + 1);
    if (!/windowsHide:\s*true/.test(call)) found.push({ line: lineOf(text, m.index), call: call.replace(/\s+/g, " ").slice(0, 200) });
  }
  return { starts, findings: found };
}

/** Текст PowerShell без комментариев; строка-продолжение (` в конце) склеена с первой, номера строк прежние. */
function powershellCode(text) {
  const lines = text.replace(/<#[\s\S]*?#>/g, (m) => m.replace(/[^\n]/g, " "))
    .split("\n").map((line) => (/^\s*#/.test(line) ? "" : line.replace(/\r$/, "")));
  for (let i = lines.length - 2; i >= 0; i--) {
    if (lines[i].endsWith("`")) { lines[i] = `${lines[i].slice(0, -1)} ${lines[i + 1].trim()}`; lines[i + 1] = ""; }
  }
  return lines.join("\n");
}

/** Запуски PowerShell, которые откроют окно, — [{ line, text }]. js — команда внутри строк JS. */
export function powershellFindings(text, { js = false } = {}) {
  const code = js ? codeOnly(text, { strings: false }) : powershellCode(text);
  const found = [];
  let starts = 0;
  const lines = code.split("\n");
  lines.forEach((line, index) => {
    const at = { line: index + 1, text: line.trim().slice(0, 200) };
    if (/\bStart-Process\s+(?:-FilePath\s+)?(?:['"$][^\s]*|[A-Za-z][\w.\\:-]*)/i.test(line)) {
      starts++;
      if (!/-WindowStyle\s+Hidden\b|-NoNewWindow\b/i.test(line)) found.push(at);
    }
    if (js) return;
    if (/Diagnostics\.Process\]::Start\(\s*['"]/i.test(line)) { starts++; found.push(at); }
    for (const name of PROCESS_STARTERS) {
      // Вызов, а не упоминание: имя не в кавычках, за ним аргумент; объявление функции — не вызов.
      for (const m of line.matchAll(new RegExp(String.raw`(?<![\w'"-])${name}(?=\s+[^\s|)}])`, "g"))) {
        if (/function\s+$/i.test(line.slice(0, m.index))) continue;
        starts++;
        if (name === "Start-ScrubbedConsoleProcess" || !/-NoWindow\b/.test(line)) found.push(at);
      }
    }
  });
  // ProcessStartInfo: до своего Process]::Start — UseShellExecute = $false и CreateNoWindow = $true.
  for (const m of code.matchAll(/\$(\w+)\s*=\s*New-Object\s+(?:System\.)?Diagnostics\.ProcessStartInfo/gi)) {
    starts++;
    const rest = code.slice(m.index);
    const stop = rest.search(new RegExp(String.raw`Process\]::Start\(\s*\$${m[1]}\b`, "i"));
    const body = stop < 0 ? rest : rest.slice(0, stop);
    const v = escape(`$${m[1]}`);
    // Окно по ключу -NoWindow — только в функции из PROCESS_STARTERS: её вызовы проверены выше.
    const owner = [...code.slice(0, m.index).matchAll(/^\s*function\s+([\w-]+)/gim)].at(-1)?.[1];
    const hidden = new RegExp(String.raw`${v}\.CreateNoWindow\s*=\s*\$true`, "i").test(body)
      || (PROCESS_STARTERS.includes(owner) && new RegExp(String.raw`${v}\.CreateNoWindow\s*=\s*\[bool\]\$NoWindow\b`, "i").test(body));
    if (!new RegExp(String.raw`${v}\.UseShellExecute\s*=\s*\$false`, "i").test(body) || !hidden) {
      found.push({ line: lineOf(code, m.index), text: `$${m[1]} = New-Object ProcessStartInfo — без UseShellExecute = $false и CreateNoWindow = $true` });
    }
  }
  return { starts, findings: found };
}

function tracked() {
  return execFileSync("git", ["-C", ROOT, "ls-files", "-z", "*.mjs", "*.js", "*.cjs", "*.ts", "*.ps1", "*.psm1"], { windowsHide: true, encoding: "utf8" })
    .split("\0").filter(Boolean);
}

/** Находки по всему репозиторию минус исключения; заодно — неиспользованные исключения. */
function scan() {
  const left = [];
  const used = new Set();
  let nodeStarts = 0;
  let psStarts = 0;
  const shellOpens = new Map();
  for (const file of tracked()) {
    // Сам этот файл — примеры запусков и список исключений, не запуски.
    if (file === "tests/test-no-windows.mjs") continue;
    const text = readFileSync(join(ROOT, file), "utf8").replace(/^\uFEFF/, "").replaceAll("\r\n", "\n") /* копия с CRLF (Windows) — то же, что LF */;
    const ps = /\.psm?1$/.test(file);
    const lists = [];
    if (!ps) {
      const node = nodeFindings(text);
      nodeStarts += node.starts;
      lists.push(...node.findings.map((f) => ({ ...f, show: f.call, allowed: NODE_WINDOWS.findIndex((a) => a.file === file && f.call.includes(a.call)) })));
      const opens = (codeOnly(text).match(/\bshell\.(openExternal|openPath|showItemInFolder|openItem)\s*\(/g) ?? []).length;
      if (opens) shellOpens.set(file, opens);
    }
    const shell = powershellFindings(text, { js: !ps });
    psStarts += shell.starts;
    lists.push(...shell.findings.map((f) => ({ ...f, show: f.text, allowed: POWERSHELL_WINDOWS.findIndex((a) => a.file === file && f.text.includes(a.text)) })));
    for (const f of lists) {
      const key = `${f.call === undefined ? "ps" : "node"}:${f.allowed}`;
      if (f.allowed >= 0) used.add(key);
      else left.push(`${file}:${f.line}: ${f.show}`);
    }
  }
  const unused = [
    ...NODE_WINDOWS.filter((_, i) => !used.has(`node:${i}`)).map((a) => `${a.file}: ${a.call}`),
    ...POWERSHELL_WINDOWS.filter((_, i) => !used.has(`ps:${i}`)).map((a) => `${a.file}: ${a.text}`),
  ];
  return { left, unused, nodeStarts, psStarts, shellOpens };
}

test("каждый запуск программы — без окна; окна — только те, что открывает владелец", () => {
  const { left, unused, nodeStarts, psStarts } = scan();
  // Проверка видит запуски: иначе зелёный результат ничего бы не значил.
  assert.ok(nodeStarts > 200, `запусков Node найдено ${nodeStarts}`);
  assert.ok(psStarts > 15, `запусков PowerShell найдено ${psStarts}`);
  assert.deepEqual(left, [], "запуск без скрытия окна: Node — windowsHide: true; Start-Process — -WindowStyle Hidden; ProcessStartInfo — UseShellExecute = $false и CreateNoWindow = $true");
  assert.deepEqual(unused, [], "исключение больше не нужно — убрать из списка");
});

test("Electron открывает браузер и проводник только по нажатию владельца", () => {
  const { shellOpens } = scan();
  assert.deepEqual(Object.fromEntries(shellOpens), Object.fromEntries(SHELL_OPENS.map((a) => [a.file, a.count])));
});

test("негатив-контроль: проверка находит запуск без скрытия и не путает его со строкой", () => {
  const head = 'import { spawn, execFile } from "node:child_process";\nimport { promisify } from "node:util";\n';
  const count = (body) => nodeFindings(head + body).findings.length;
  assert.equal(count('spawn("x", []);'), 1);
  assert.equal(count('spawn("x", [], { windowsHide: true });'), 0);
  assert.equal(count('spawn("x", [], { windowsHide: false });'), 1);
  assert.equal(count('const run = promisify(execFile);\nawait run("git", ["status"]);'), 1, "через promisify");
  assert.equal(count('await promisify(execFile)("git", []);'), 1);
  assert.equal(count('function go({ spawnImpl = spawn } = {}) { return spawnImpl("x", []); }'), 1, "через значение по умолчанию");
  assert.equal(count('const s = "spawn(\\"x\\")"; // spawn("y")\n/* spawn("z") */'), 0, "в строке и комментарии — не вызов");
  assert.equal(count("const t = `${spawn(\"x\", [])}`;"), 1, "внутри ${…} шаблона — вызов");
  assert.equal(count("const re = /spawn(/; const o = { spawn(a) { return a; } };"), 0, "регулярное выражение и метод — не вызов");
  const ps = (body) => powershellFindings(body).findings.length;
  const start = "Start-" + "Process"; // целиком в этом файле не пишется: проверка нашла бы его здесь
  assert.equal(ps(`${start} powershell -ArgumentList 'x'`), 1);
  assert.equal(ps(`${start} powershell -ArgumentList 'x' -WindowStyle Hidden`), 0);
  assert.equal(ps(`${start} -FilePath 'node' \`\n    -ArgumentList 'x' \`\n    -WindowStyle Hidden -PassThru`), 0, "продолжение строки");
  assert.equal(ps(`# ${start} powershell`), 0, "комментарий");
  assert.equal(ps("$i = New-Object Diagnostics.ProcessStartInfo\n$i.UseShellExecute = $false\n$p = [Diagnostics.Process]::Start($i)"), 1, "без CreateNoWindow");
  assert.equal(ps("$i = New-Object Diagnostics.ProcessStartInfo\n$i.UseShellExecute = $false\n$i.CreateNoWindow = $true\n$p = [Diagnostics.Process]::Start($i)"), 0);
  assert.equal(ps("Start-ScrubbedProcess $node.Source $line"), 1, "без -NoWindow");
  assert.equal(ps("Start-ScrubbedProcess $node.Source $line -NoWindow"), 0);
  assert.equal(powershellFindings(`const s = "${start} -FilePath 'powershell.exe' -ArgumentList x";`, { js: true }).findings.length, 1, "команда PowerShell в строке JS");
});
