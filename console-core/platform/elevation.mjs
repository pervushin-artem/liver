// Права администратора для Liver на Windows (решение владельца 29.12.2026): вся панель —
// программа, сервер, служба и агенты — работает с повышенными правами (высокий уровень
// целостности). Иначе Windows (UIPI) не пускает ввод агентов к «Диспетчеру задач» и окнам
// «от имени администратора».
//
// Как без окна UAC на каждом запуске: задача Планировщика заданий этого человека с
// «Выполнять с наивысшими правами» (RunLevel HighestAvailable, LogonType InteractiveToken —
// окна и значок в трее появляются в его сеансе). Запуск задачи (`schtasks /run`) окна UAC не
// показывает; создать или изменить её — нужны права администратора, один раз.
// Две задачи на одну папку программы: «запуск» (без триггеров, её запускают значок и
// перезапуск) и «вход в систему» (триггер входа, программа только значком в трее), если
// включён автозапуск. Имя — от пути папки программы: у копии в другой папке — свои задачи.
//
// Здесь — только Windows: на macOS и Linux нет UIPI, а работа от root там вредна
// (elevationSupported — false, остальное не зовётся). Решения «перезапускаться ли через
// задачу» — console-core/elevation.mjs.

import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, win32 } from "node:path";

import { windowsProgram } from "./exec-search.mjs"; // и не искать программы в текущей папке
import { openUrlCommand } from "./programs.mjs";
import { windowsPowerShellEnv } from "../winps.mjs";

/** Папка задач Liver в Планировщике заданий. */
export const TASK_FOLDER = "\\Liver\\";
/** Аргумент, с которым программу запускает задача: такой запуск не перезапускается снова. */
export const VIA_TASK_ARG = "--liver-via-task";
/** Высокий уровень целостности (S-1-16-12288) и выше — процесс с повышенными правами. */
const HIGH_INTEGRITY = 12288;
/** Код Windows «Операция отменена пользователем» — человек сказал «Нет» в окне UAC. */
export const DECLINED = 1223;

/** Открыть ссылку браузером без прав администратора (через Проводник), а не от имени окна с правами. */
export function unelevatedOpenCommand(url, env = process.env) {
  return [win32.join(env.SystemRoot || env.windir || "C:\\Windows", "explorer.exe"), [url]];
}

/**
 * Открыть чужой адрес (ссылку со страницы, в том числе от агентов) в браузере владельца. На
 * Windows — Проводником, а не `cmd /c start`: cmd исполнил бы знак & внутри адреса как новую
 * команду, а браузер, открытый Проводником, не получает прав администратора от окна.
 */
export function openOutsideCommand(url, platform = process.platform, env = process.env) {
  return platform === "win32" ? unelevatedOpenCommand(url, env).flat() : openUrlCommand(url, platform);
}

/** Есть ли у этой системы повышение прав для панели. Только Windows. */
export function elevationSupported(platform = process.platform) {
  return platform === "win32";
}

const real = (path) => { try { return realpathSync.native(path); } catch { return resolve(path); } };

/** SID человека: локальная учётная запись или домен (S-1-5-21-…), Microsoft Entra ID (S-1-12-1-…). */
export const USER_SID = /^S-1-(?:5-21|12-1)-[\d-]+$/;

/**
 * Имена задач этой папки программы (desktop/) этого человека: { main, logon }. SID — в хэше:
 * у другого пользователя компьютера с той же папкой — свои задачи.
 */
export function taskNames(appDir, sid) {
  const hash = createHash("sha256").update(`${sid}\0${real(appDir).toLowerCase()}`).digest("hex").slice(0, 10);
  return { main: `${TASK_FOLDER}Liver-${hash}`, logon: `${TASK_FOLDER}Liver-${hash}-logon` };
}

/**
 * Маркер процесса по выводу `whoami /user /groups /fo csv /nh`: { sid, elevated, adminCapable }.
 * Подписи групп — на языке Windows, поэтому только SID: первый — сам пользователь, метка
 * целостности S-1-16-<уровень>, «Администраторы» S-1-5-32-544 (у неповышенного — «только для
 * запрета», но есть: значит, Windows может повысить его по UAC). Не прочли — null.
 */
export function parseToken(text) {
  const sids = String(text ?? "").match(/S-1-[\d-]+/g) ?? [];
  const sid = sids[0];
  if (!sid || !USER_SID.test(sid)) return null;
  const level = sids.map((s) => /^S-1-16-(\d+)$/.exec(s)).find(Boolean);
  if (!level) return null;
  return { sid, elevated: Number(level[1]) >= HIGH_INTEGRITY, adminCapable: sids.includes("S-1-5-32-544") };
}

/** Маркер этого процесса (whoami.exe из System32, ~30 мс) или null — не узнать. */
/** Маркер этого процесса один раз за его жизнь (он не меняется). */
export function ownToken() {
  if (ownToken.value === undefined) ownToken.value = readToken();
  return ownToken.value;
}

export function readToken({ run = execFileSync } = {}) {
  try {
    return parseToken(run(windowsProgram("whoami.exe"), ["/user", "/groups", "/fo", "csv", "/nh"], { encoding: "latin1", windowsHide: true, timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }));
  } catch { return null; }
}

const xmlText = (value) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);

function plain(value, what) {
  if (/[\u0000-\u001f\u007f"]/.test(String(value))) throw new Error(`${what}: управляющий знак или кавычка — задача не создана`);
  return String(value);
}

/**
 * Определение задачи (XML Планировщика заданий, схема 1.2).
 * sid — пользователь; program — electron.exe; appDir — папка desktop/; highest — с
 * наивысшими правами (выключатель в «Настройках»); logon — триггер входа этого человека и
 * программа только значком; enabled — false только у проверочной задачи (не сработает).
 * Без предела времени (по умолчанию задача снимается через 72 часа) и с обычным приоритетом
 * (по умолчанию 7 — ниже обычного, его унаследовали бы агенты); копии параллельно: второй
 * запуск значком при открытой программе должен дойти до неё (она покажет окно).
 */
export function taskXml({ sid, program, appDir, highest, logon = false, enabled = true, description = "Liver" }) {
  if (!USER_SID.test(String(sid))) throw new Error("no SID");
  const args = [`"${plain(appDir, "appDir")}"`, ...(logon ? ["--hidden"] : []), VIA_TASK_ARG].join(" ");
  const flag = (value) => (value ? "true" : "false");
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    `  <RegistrationInfo><Author>Liver</Author><Description>${xmlText(description)}</Description></RegistrationInfo>`,
    logon ? `  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${sid}</UserId><Delay>PT5S</Delay></LogonTrigger></Triggers>` : "  <Triggers />",
    `  <Principals><Principal id="Author"><UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>${highest ? "HighestAvailable" : "LeastPrivilege"}</RunLevel></Principal></Principals>`,
    "  <Settings>",
    "    <MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <AllowHardTerminate>true</AllowHardTerminate>",
    "    <StartWhenAvailable>false</StartWhenAvailable>",
    "    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>",
    "    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>",
    "    <AllowStartOnDemand>true</AllowStartOnDemand>",
    `    <Enabled>${flag(enabled)}</Enabled>`,
    "    <Hidden>false</Hidden>",
    "    <RunOnlyIfIdle>false</RunOnlyIfIdle>",
    "    <WakeToRun>false</WakeToRun>",
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "    <Priority>4</Priority>",
    "  </Settings>",
    '  <Actions Context="Author">',
    `    <Exec><Command>${xmlText(plain(program, "program"))}</Command><Arguments>${xmlText(args)}</Arguments><WorkingDirectory>${xmlText(appDir)}</WorkingDirectory></Exec>`,
    "  </Actions>",
    "</Task>",
    "",
  ].join("\r\n");
}

/**
 * Что задача делает, по её XML из `schtasks /query /xml`: { highest, enabled, viaTask } или
 * null. Только теги и постоянные слова: вывод schtasks идёт в кодовой странице консоли, и
 * путь с кириллицей в нём искажён — путь не сверяется (имя задачи и так от пути папки).
 */
export function parseTask(text) {
  const xml = String(text ?? "");
  if (!/<Task[\s>]/.test(xml)) return null;
  const tag = (name) => new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(xml)?.[1] ?? null;
  const settings = /<Settings>([\s\S]*?)<\/Settings>/.exec(xml)?.[1] ?? "";
  return {
    highest: tag("RunLevel") === "HighestAvailable",
    enabled: !/<Enabled>\s*false\s*<\/Enabled>/.test(settings),
    viaTask: (tag("Arguments") ?? "").includes(VIA_TASK_ARG),
    userId: tag("UserId"),
  };
}

const SCHTASKS = () => windowsProgram("schtasks.exe");

/**
 * Прежний автозапуск Windows — ярлык «Агенты (фон)» в «Автозагрузке» (install/install.ps1
 * -Autostart, когда задача входа не встала): поднимает сервер и службу без прав администратора.
 */
export function legacyAutostartLink(env = process.env) {
  const roaming = env.APPDATA || join(env.USERPROFILE || homedir(), "AppData", "Roaming");
  return join(roaming, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "Агенты (фон).lnk");
}

/** Задача по имени: { highest, enabled, viaTask, userId } или null — её нет (или не прочесть). */
export function queryTask(name, { run = spawnSync } = {}) {
  const result = run(SCHTASKS(), ["/query", "/tn", name, "/xml"], { windowsHide: true, timeout: 15_000, encoding: "latin1", stdio: ["ignore", "pipe", "pipe"] });
  return result.status === 0 ? parseTask(result.stdout) : null;
}

/**
 * Метка «программа, запущенная задачей, поднялась» (desktop/main.mjs пишет её первым делом):
 * Планировщик отвечает «запущено» сразу, а процесса может так и не быть (сбой, политика).
 * Во временной папке человека, по имени задачи.
 */
export const startedMarkFile = (name, dir = tmpdir()) => join(dir, `liver-task-${createHash("sha256").update(String(name)).digest("hex").slice(0, 12)}.started`);

export function markStarted(name, { dir = tmpdir(), now = Date.now() } = {}) {
  writeFileSync(startedMarkFile(name, dir), String(now));
}

/** Ждать метку не старше since (синхронно: окно ещё не создано). true — программа задачи поднялась. */
export function waitStarted(name, since, { timeoutMs = 15_000, dir = tmpdir(), now = () => Date.now(), sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } = {}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    let at = 0;
    try { at = Number(readFileSync(startedMarkFile(name, dir), "utf8")); } catch { /* ещё нет */ }
    if (at >= since) return true;
    if (now() >= deadline) return false;
    sleep(200);
  }
}

/** Запустить задачу (окна UAC нет: права даёт сама задача). true — Планировщик её запустил. */
export function runTask(name, { run = spawnSync } = {}) {
  const result = run(SCHTASKS(), ["/run", "/tn", name], { windowsHide: true, timeout: 15_000, stdio: "ignore" });
  return result.status === 0;
}

const psQuoted = (text) => `'${String(text).replace(/['\u2018\u2019\u201A\u201B]/g, "$&$&")}'`;
/** Имя задачи в папке Liver: только то, что даёт taskNames (буквы, цифры, дефис). */
const leafOf = (name) => {
  const leaf = String(name).startsWith(TASK_FOLDER) ? String(name).slice(TASK_FOLDER.length) : "";
  if (!/^[A-Za-z0-9-]{1,80}$/.test(leaf)) throw new Error(`task name ${name}`);
  return leaf;
};

/**
 * Команда PowerShell, которая создаёт (или заменяет) и удаляет задачи через COM Планировщика
 * заданий. XML — внутри самой команды (сжатый, base64), а не файлом: файл во временной папке
 * человека любая его программа подменила бы, пока он отвечает в окне UAC. Код выхода — 0 или 1.
 */
export function tasksScript({ create = [], remove = [] }) {
  const packed = (xml) => gzipSync(Buffer.from(xml, "utf8")).toString("base64");
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    "function Unpack([string]$b) { $z = New-Object IO.Compression.GZipStream((New-Object IO.MemoryStream(,[Convert]::FromBase64String($b))), [IO.Compression.CompressionMode]::Decompress); (New-Object IO.StreamReader($z, [Text.Encoding]::UTF8)).ReadToEnd() }",
    "try {",
    "  $s = New-Object -ComObject Schedule.Service; $s.Connect()",
    `  try { $f = $s.GetFolder(${psQuoted(TASK_FOLDER.slice(0, -1))}) } catch { $f = $s.GetFolder('\\').CreateFolder(${psQuoted(TASK_FOLDER.slice(1, -1))}) }`,
  ];
  // 6 — создать или заменить; 3 — маркер вошедшего человека (InteractiveToken).
  for (const { name, xml } of create) lines.push(`  [void]$f.RegisterTask(${psQuoted(leafOf(name))}, (Unpack '${packed(xml)}'), 6, $null, $null, 3)`);
  // Удаление: задачи уже нет (0x80070002) — не ошибка.
  for (const name of remove) lines.push(`  try { $f.DeleteTask(${psQuoted(leafOf(name))}, 0) } catch { if ($_.Exception.HResult -ne -2147024894) { throw } }`);
  lines.push("  exit 0", "} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }");
  return lines.join("\n");
}

/**
 * Та же команда с правами администратора: одно окно UAC на всё. Окно PowerShell скрыто.
 * «Нет» в окне UAC (ERROR_CANCELLED) — код DECLINED, другой сбой запуска — 1.
 */
export function elevatedScript(inner) {
  const encoded = Buffer.from(inner, "utf16le").toString("base64");
  return [
    "$ErrorActionPreference = 'Stop'",
    `try { $p = Start-Process -FilePath ${psQuoted(windowsProgram("powershell.exe"))} -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}' }`,
    `catch { $code = 1; $e = $_.Exception; while ($e) { if ($e.NativeErrorCode -eq ${DECLINED}) { $code = ${DECLINED} }; $e = $e.InnerException }; exit $code }`,
    "exit $p.ExitCode",
  ].join("\n");
}

/** Запуск без ожидания цикла событий: окно UAC ждёт человека минутами, сервер панели работает. → { status } */
export function spawnAsync(program, args, options) {
  return new Promise((done) => {
    const child = spawn(program, args, { ...options, windowsHide: true });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* уже вышел */ } }, options.timeout ?? 60_000);
    child.once("error", () => { clearTimeout(timer); done({ status: 1 }); });
    child.once("exit", (code) => { clearTimeout(timer); done({ status: code ?? 1 }); });
  });
}

async function runPowerShell(script, run, timeout) {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const result = await run(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], { windowsHide: true, timeout, stdio: "ignore", env: windowsPowerShellEnv() });
  return result?.status ?? 1;
}

/**
 * Привести задачи к нужному виду: create — [{ name, xml }], remove — имена. Сначала без
 * прав администратора (задачу без наивысших прав человек создаёт сам); не вышло и
 * elevate — то же одной командой через окно UAC. → { ok, elevated, declined, code }.
 * Окно UAC ждёт человека до пяти минут; ответ позже применится целиком (XML — в самой команде),
 * но выключатель панели тогда не записан — «Настройки» покажут, что вышло.
 */
export async function applyTasks({ create = [], remove = [] }, { elevate = false, needsAdmin = false, run = spawnAsync } = {}) {
  const script = tasksScript({ create, remove });
  if (!needsAdmin) {
    const code = await runPowerShell(script, run, 60_000);
    if (code === 0) return { ok: true, elevated: false, declined: false, code };
    if (!elevate) return { ok: false, elevated: false, declined: false, code };
  }
  const code = await runPowerShell(elevatedScript(script), run, 5 * 60_000);
  return { ok: code === 0, elevated: true, declined: code === DECLINED, code };
}
