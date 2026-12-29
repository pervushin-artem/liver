// Обновление панели в один клик (запрос владельца 28.11.2026: «вышла 1.1 на GitHub —
// панель обновляется по одной кнопке, а проекты, агенты, переписки не страдают»).
//
// Версия кода — номер правки: последняя метка выпуска vX.Y.Z плюс правки main после неё
// (console-core/code-version.mjs; владелец, 29.12.2026: «каждая мелкая правка — +0.0001»).
// Обновления — правки ветки main на GitHub (UPDATE_REF), а не только метки: установщики
// собираются изредка, а человек с любого из них получает кнопкой всё до последней правки.
// Панель установлена клоном репозитория (README, установщик кладёт .git), поэтому обновление — git:
//   1. fetch ветки и меток; вершина main не в истории копии — «доступно обновление»;
//   2. перед обновлением: рабочая папка кода чистая (иначе правки владельца пропали
//      бы), копия настроек панели — в <AGENT_CONSOLE_HOME>\backups\<время>-v<версия>;
//   3. переход на правку (fast-forward ветки, иначе отсоединённая правка);
//   4. зависимости моста Codex, если поменялся его package-lock и они стояли; программы
//      Liver (desktop/: Electron), если поменялся её package-lock или Electron ещё нет —
//      панель открывается только в ней. Открытую программу перед этим закрывают (её файлы
//      заняты), restart.mjs откроет её снова;
//   5. самопроверка нового кода отдельным процессом; не прошла — откат на прежнюю
//      правку, обновление считается несостоявшимся.
//
// Мелкие обновления и версии (владелец, 16.12.2026; номера x.yyyy — 27.12.2026,
// console-core/version.mjs): мелкое обновление — шаг внутри своего старшего номера
// (1.3052 → 1.3060), его панель ставит по настройке автообновления и потом говорит, что
// нового; новая версия (смена старшего номера, 2.0000) — полоса «Вышла версия» и кнопка.
// checkForUpdate отдаёт обе: patchTarget — последняя правка своего старшего номера, target —
// вершину main. «Что нового» — строки правок с их номерами и слова меток выпусков.
// Данные агентов (реестр, токены, доступ, роли, переписки) живут вне репозитория
// (docs/КОНФИГУРАЦИЯ.md) — обновление кода их не касается. Копия настроек — на
// случай, если новая версия переведёт их в новый формат, а владелец захочет назад.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { closeDesktopApp, electronBinary } from "../install/install-desktop.mjs";
import { readLanguage, TextError, translator } from "./i18n.mjs";
import { consoleHome } from "./paths.mjs";
import { currentVersion as versionOf, describeArgs, versionFromDescribeText } from "./code-version.mjs";
import { compareVersions, encodeVersion, formatVersion, isSmallStep, parseVersion, SEMVER_TAG, versionFile } from "./version.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export { compareVersions, formatVersion, isSmallStep, SEMVER_TAG };

/** Откуда приходят обновления: ветка main на GitHub (каждая её правка — +0.0001). */
const UPDATE_REF = "refs/remotes/origin/main";
/** Правка, на которую обновляться: полный sha (SHA-1 или SHA-256). */
const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** «Что нового»: не больше строк правок (дальше — «…и ещё N»). */
const NOTES_MAX = 40;

/** Версия кода: метка выпуска + правки после неё (code-version.mjs), иначе VERSION. "1.3052.0". */
export function currentVersion(root = REPO_ROOT) {
  return versionOf(root);
}

const run = promisify(execFile);

// Асинхронно: проверка ходит в сеть (fetch), а сервер панели не должен замирать на ней.
function defaultGit(root) {
  return async (args, { timeoutMs = 60_000 } = {}) => (await run("git", args, {
    cwd: root, encoding: "utf8", windowsHide: true, timeout: timeoutMs,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  })).stdout.trim();
}

/** Установлена ли панель клоном git (иначе обновление по кнопке недоступно). */
export async function isGitInstall(root = REPO_ROOT, git = defaultGit(root)) {
  if (!existsSync(join(root, ".git"))) return false;
  try { return (await git(["rev-parse", "--is-inside-work-tree"])) === "true"; } catch { return false; }
}

/** Номер правки ref тем же счётом, что currentVersion, но асинхронным git (его подменяют тесты). */
async function versionOfRef(git, ref) {
  try { return versionFromDescribeText(await git(describeArgs(ref))); } catch { return null; }
}

/** Есть ли a в истории b (a — предок b или она сама). */
const isAncestor = (git, a, b) => git(["merge-base", "--is-ancestor", a, b]).then(() => true, () => false);

/**
 * Метки выпусков, которые есть в истории target и которых нет у HEAD. Фильтры --merged и
 * --no-merged вместе git до 2.29 не понимает (берёт последний), поэтому второй — проверкой предка.
 */
async function tagsBetween(git, target, format = "%(refname:short)") {
  let lines;
  try { lines = (await git(["tag", "--list", "v*", "--merged", target, `--format=%(refname:short) ${format}`])).split(/\r?\n/).filter(Boolean); } catch { return []; }
  const out = [];
  for (const line of lines) {
    const name = line.slice(0, line.indexOf(" "));
    if (SEMVER_TAG.test(name) && !(await isAncestor(git, name, "HEAD"))) out.push(line.slice(name.length + 1));
  }
  return out;
}

/** «Что нового» с HEAD до target: правки от новой к старой («1.3052 — …») со словами меток выпусков. */
async function notesBetween(git, target, latest) {
  const tagNotes = new Map();
  const tagged = new Set();   // правки под метками выпусков: за меткой счёт идёт от прежней
  try {
    for (const line of await tagsBetween(git, target, "%(objectname) %(*objectname) %(refname:short)")) {
      // У простой метки %(*objectname) пустое: "<правка>  <имя>".
      const [object, peeled, name] = line.split(" ");
      if (!SEMVER_TAG.test(name)) continue;
      tagged.add(peeled || object);
      const text = (await git(["tag", "--list", name, "--format=%(contents)"])).replace(/-----BEGIN PGP SIGNATURE-----[\s\S]*$/, "").trim();
      if (text) tagNotes.set(peeled || object, text);
    }
  } catch { /* без слов меток — только правки */ }
  let lines;
  try { lines = (await git(["log", "--first-parent", "--format=%H %s", `HEAD..${target}`])).split(/\r?\n/).filter(Boolean); } catch { return ""; }
  // Номер считается по первым родителям (code-version.mjs): каждая строка ниже — на 0.0001
  // меньше; под меткой (новый старший номер) — номер её предшественницы, спрошенный у git.
  let number = latest;
  const shown = [];
  for (const line of lines.slice(0, NOTES_MAX)) {
    const cut = line.indexOf(" ");
    const sha = line.slice(0, cut);
    const head = `${formatVersion(number)} — ${line.slice(cut + 1).trim()}`;
    shown.push(tagNotes.has(sha) ? `${head}\n${tagNotes.get(sha)}` : head);
    const { major, value } = parseVersion(number);
    number = tagged.has(sha) ? ((await versionOfRef(git, `${sha}^`)) ?? encodeVersion(major, Math.max(0, value - 1))) : encodeVersion(major, Math.max(0, value - 1));
  }
  if (lines.length > NOTES_MAX) shown.push(`… +${lines.length - NOTES_MAX}`);
  return shown.join("\n");
}

/** Правки с HEAD до target по первым родителям — столько обновлений по +0.0001. */
async function countBetween(git, target) {
  try { return Number(await git(["rev-list", "--first-parent", "--count", `HEAD..${target}`])) || 0; } catch { return 0; }
}


/**
 * Есть ли новая версия. fetch — false в тестах и при частом опросе. Обновления — правки ветки
 * main на GitHub (UPDATE_REF); её у копии нет — самая новая метка выпуска, как раньше. Новое ли —
 * решает история git (цель не в прошлом этой копии), а не номера: номера — для показа и для
 * выбора «мелкое или новая версия». Возвращает {supported, current, latest, available, notes,
 * count, target, kind, patchTarget, patchVersion, patchNotes, patchCount}: target — правка (sha),
 * на которую обновляться; kind — patch (мелкое, в своём старшем номере: кнопкой или само) или
 * release (новый старший номер, только кнопкой); при release patchTarget — последняя правка
 * своего старшего номера, если она новее стоящей.
 */
export async function checkForUpdate({ root = REPO_ROOT, git = defaultGit(root), fetch = true } = {}) {
  const none = { latest: null, available: false, notes: "", count: 0, target: null, kind: null, patchTarget: null, patchVersion: null, patchNotes: "", patchCount: 0 };
  if (!(await isGitInstall(root, git))) return { supported: false, current: currentVersion(root), ...none };
  if (fetch) await git(["fetch", "--tags", "--quiet", "origin"], { timeoutMs: 120_000 });
  const current = (await versionOfRef(git, "HEAD")) ?? versionFile(root);
  const commitOf = async (ref) => { try { return await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]); } catch { return null; } };
  let target = await commitOf(UPDATE_REF);
  if (!target) {
    const tags = (await git(["tag", "--list", "v*"])).split(/\r?\n/).filter((t) => SEMVER_TAG.test(t)).sort((a, b) => compareVersions(b, a));
    target = tags[0] ? await commitOf(tags[0]) : null;
  }
  const latest = target ? await versionOfRef(git, target) : null;
  // Цель уже в истории копии (стоит она или новее) — обновлять нечем, какие бы ни были номера.
  if (!latest || await isAncestor(git, target, "HEAD")) return { supported: true, current, ...none, latest };
  const kind = isSmallStep(latest, current) ? "patch" : "release";
  let patchTarget = kind === "patch" ? target : null;
  if (kind === "release") {
    // Последняя правка своего старшего номера — та, что перед первой меткой нового.
    const tags = (await tagsBetween(git, target)).filter((t) => !isSmallStep(t, current)).sort(compareVersions);
    const before = tags[0] ? await commitOf(`${tags[0]}^`) : null;
    const version = before ? await versionOfRef(git, before) : null;
    if (version && isSmallStep(version, current) && !(await isAncestor(git, before, "HEAD")) && await isAncestor(git, "HEAD", before)) patchTarget = before;
  }
  const patchVersion = patchTarget ? await versionOfRef(git, patchTarget) : null;
  const patchNotes = patchTarget ? await notesBetween(git, patchTarget, patchVersion) : "";
  const patchCount = patchTarget ? await countBetween(git, patchTarget) : 0;
  const notes = patchTarget === target ? patchNotes : await notesBetween(git, target, latest);
  const count = patchTarget === target ? patchCount : await countBetween(git, target);
  return { supported: true, current, latest, available: true, notes, count, target, kind, patchTarget, patchVersion, patchNotes, patchCount };
}

/** Копия настроек панели (файлы верхнего уровня AGENT_CONSOLE_HOME) перед обновлением. */
export function backupSettings(env, version, now = new Date()) {
  const home = consoleHome(env);
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const dir = join(home, "backups", `${stamp}-v${version}`);
  mkdirSync(dir, { recursive: true });
  if (existsSync(home)) {
    for (const entry of readdirSync(home, { withFileTypes: true })) {
      if (entry.isFile() && /\.(json|txt)$/i.test(entry.name)) cpSync(join(home, entry.name), join(dir, entry.name));
    }
  }
  return dir;
}

/** Самопроверка нового кода: ядро и сервер панели импортируются в отдельном процессе. */
async function defaultSelfCheck(root) {
  await run(process.execPath, ["--input-type=module", "-e", "await import('./console-core/index.mjs'); await import('./web-panel/server.mjs');"], {
    cwd: root, windowsHide: true, timeout: 60_000,
  });
}

const npmCi = (cwd) => run(process.platform === "win32" ? "npm.cmd" : "npm", ["ci", "--no-audit", "--no-fund"], {
  cwd, windowsHide: true, timeout: 600_000, shell: process.platform === "win32",
});

async function defaultInstallDeps(root) {
  await npmCi(join(root, "codex-bridge"));
}

/** Electron программы Liver: открытая программа держит его файлы — сначала закрыть её. */
async function defaultInstallDesktop(root) {
  const appDir = join(root, "desktop");
  if ((await closeDesktopApp({ appDir })).left.length) throw new Error("Liver is still running");
  await npmCi(appDir);
  // Бывает, что npm не скачивает сам Electron (скрипты установки отключены) — докачать.
  if (!existsSync(electronBinary(appDir))) {
    await run(process.execPath, [join(appDir, "node_modules", "electron", "install.js")], { cwd: appDir, windowsHide: true, timeout: 600_000 });
  }
}

/**
 * Перейти на правку target: sha, который дала checkForUpdate (правка ветки обновлений
 * UPDATE_REF или метки выпуска), или метка vX.Y.Z. Возвращает {from, to, backup}. Бросает
 * TextError с понятной причиной. При любом сбое возвращаются и код, и библиотеки моста Codex,
 * а «вернулись» говорится, только когда это проверено. До 30.11.2026 библиотеки оставались от
 * новой версии, неудачный откат выдавался за успешный, а прерванный переход не откатывался
 * (находка независимой проверки).
 */
export async function applyUpdate(target, {
  env = process.env, root = REPO_ROOT, git = defaultGit(root), selfCheck = () => defaultSelfCheck(root),
  installDeps = () => defaultInstallDeps(root), installDesktop = () => defaultInstallDesktop(root), now = new Date(),
  prepareParts = (ref) => defaultPrepareParts(ref, { env, git }),
  installHost = () => defaultInstallHost(root),
  desktopInstalled = () => existsSync(electronBinary(join(root, "desktop"))),
} = {}) {
  const asked = String(target ?? "");
  const isTag = SEMVER_TAG.test(asked);
  if (!isTag && !COMMIT_RE.test(asked)) throw new TextError("update.bad_tag", { tag: asked.slice(0, 80) });
  if (!(await isGitInstall(root, git))) throw new TextError("update.not_git");
  const from = (await versionOfRef(git, "HEAD")) ?? versionFile(root);
  const named = isTag ? formatVersion(asked) : asked.slice(0, 12);
  let tag;   // дальше — sha правки: имя метки могли бы переставить между проверкой и переходом
  try { tag = await git(["rev-parse", "--verify", `${asked}^{commit}`]); } catch { throw new TextError("update.no_tag", { tag: named }); }
  // Правка — только из тех, что предлагает обновление: в ветке обновлений или под меткой выпуска.
  if (!isTag && !(await isAncestor(git, tag, UPDATE_REF))) {
    const tagged = (await git(["tag", "--points-at", tag]).catch(() => "")).split(/\r?\n/).some((t) => SEMVER_TAG.test(t));
    if (!tagged) throw new TextError("update.no_tag", { tag: named });
  }
  const to = (await versionOfRef(git, tag)) ?? (isTag ? asked.slice(1) : null);
  if (!to) throw new TextError("update.no_tag", { tag: named });
  // Новее ли — по истории: правка уже в прошлом копии — не новее, какой бы ни был номер.
  if (await isAncestor(git, tag, "HEAD")) throw new TextError("update.not_newer", { tag: formatVersion(to), current: formatVersion(from) });
  const dirty = await git(["status", "--porcelain", "--untracked-files=no"]);
  if (dirty) throw new TextError("update.dirty");
  let branch = "";
  try { branch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"]); } catch { branch = ""; }
  // Свои правки кода, сохранённые коммитами (форк, доработка под себя): новая версия
  // не продолжает их историю. Кнопка их не перетирает — слить версию с ними может
  // только человек (git merge), и панель говорит об этом прямо.
  if (!(await isAncestor(git, "HEAD", tag))) throw new TextError("update.diverged", { tag: formatVersion(to), gitTag: isTag ? asked : tag });

  // Части, которые панель ставит сама (распознавание голоса), — новой версии и до перехода:
  // «обновлено» значит обновлено всё. Не встали (нет сети) — версия не меняется вовсе.
  try { await prepareParts(tag); }
  catch (error) { throw new TextError("update.parts_failed", { tag: formatVersion(to), error: partsErrorText(error, env) }); }

  const backup = backupSettings(env, from, now);
  const previous = await git(["rev-parse", "HEAD"]);
  // Библиотеки частей кода со своим package-lock: мост Codex — если стояли, программа Liver —
  // и если её ещё нет (панель открывается только в ней).
  const lockOf = (dir) => existsSync(join(root, dir, "package-lock.json")) ? readFileSync(join(root, dir, "package-lock.json"), "utf8") : "";
  const parts = [
    { dir: "codex-bridge", install: installDeps, installed: existsSync(join(root, "codex-bridge", "node_modules")), whenMissing: false },
    { dir: "desktop", install: installDesktop, installed: desktopInstalled(), whenMissing: true },
  ].map((part) => ({ ...part, lock: lockOf(part.dir), touched: false }));
  // Несохранённых правок нет (проверено выше), поэтому --hard чужого не стирает.
  const rollbackCommand = branch ? ["reset", "--quiet", "--hard", previous] : ["checkout", "--quiet", "--force", "--detach", previous];
  async function rollBack(doneKey) {
    let restored = false;
    try {
      await git(rollbackCommand);
      const head = await git(["rev-parse", "HEAD"]);
      const changed = await git(["status", "--porcelain", "--untracked-files=no"]);
      const sameBranch = !branch || (await git(["symbolic-ref", "--quiet", "--short", "HEAD"])) === branch;
      restored = head === previous && !changed && sameBranch;
    } catch { restored = false; }
    if (!restored) {
      throw new TextError("update.rollback_failed", { tag: formatVersion(to), current: formatVersion(from), command: `git ${rollbackCommand.filter((a) => a !== "--quiet").join(" ")}` });
    }
    for (const part of parts.filter((p) => p.touched)) {
      try { await part.install(); } catch { throw new TextError("update.rollback_deps_failed", { tag: formatVersion(to), current: formatVersion(from) }); }
    }
    throw new TextError(doneKey, { tag: formatVersion(to), current: formatVersion(from) });
  }

  try {
    if (branch) await git(["merge", "--ff-only", "--quiet", tag]);
    else await git(["checkout", "--quiet", "--detach", tag]);
  } catch {
    // Переход мог оборваться на середине (на Windows — занятый файл).
    await rollBack("update.checkout_failed");
  }

  try {
    for (const part of parts) {
      const needed = part.installed ? lockOf(part.dir) !== part.lock : part.whenMissing && existsSync(join(root, part.dir, "package.json"));
      if (!needed) continue;
      // До вызова: npm ci удаляет прежние библиотеки первым делом. Не стояли — и возвращать нечего.
      part.touched = part.installed;
      await part.install();
    }
    // Библиотеки консолей агентов (Windows) новой версии — сейчас, а не при первом запуске:
    // каталог по версии, прежний остаётся — откату возвращать нечего.
    await installHost();
    await selfCheck();
  } catch {
    await rollBack("update.rolled_back");
  }
  return { from, to: (await versionOfRef(git, "HEAD")) ?? versionFile(root), backup };
}

/** Причина словами панели: у ошибок частей — ключ словаря (voice.error.*), а не текст. */
function partsErrorText(error, env) {
  let text = String(error?.message ?? error ?? "");
  if (error?.key) { try { text = translator(readLanguage(env))(error.key, error.params ?? {}); } catch { /* ключ как есть */ } }
  return text.split(/\r?\n/)[0].slice(0, 300);
}

/**
 * Части версии tag, которые ставит панель: voice-parts.json из этой версии (git show) — его
 * ставит ensureVoice ещё прежним кодом (формат таблицы общий). Таблицы в версии нет — ничего.
 */
export async function defaultPrepareParts(tag, { env = process.env, git, ensure, ensureFfmpeg } = {}) {
  // Свои программы установщика (ffmpeg): у поставленного раньше их нет — ставим по таблице версии.
  let table = null;
  try { table = JSON.parse(String(await git(["show", `${tag}:tools/package-parts.json`])).replace(/^\uFEFF/, "")); } catch { table = null; }
  if (table?.ffmpeg) {
    const runFfmpeg = ensureFfmpeg ?? (await import("./runtime-parts.mjs")).ensureBundledFfmpeg;
    await runFfmpeg({ parts: table });   // не скачалось — бросает: держит обновление, как голос
  }
  let text;
  try { text = await git(["show", `${tag}:console-core/voice-parts.json`]); } catch { return { skipped: "no-table" }; }
  let parts;
  try { parts = JSON.parse(String(text).replace(/^\uFEFF/, "")); } catch { return { skipped: "bad-table" }; }
  const runVoice = ensure ?? (await import("./voice-runtime.mjs")).ensureVoice;
  // Видеокарту (необязательную) решит запуск новой версии: обновление её не ждёт.
  try { return await runVoice({ env, parts, gpu: { skip: true } }); }
  catch (error) {
    // Держит обновление только то, что пройдёт само: не скачалось (сеть). Сборка не запустилась
    // на этой машине, мало места, нет сборки — обновлению не мешает: панель скажет об этом в
    // настройках и повторит при запуске (ensureVoice), а обновления не встанут навсегда.
    if (error?.key === "voice.error.download_failed") throw error;
    return { skipped: error?.key ?? "failed" };
  }
}

/** Библиотеки консолей агентов версии, на которую перешли (console-host/runtime.mjs; только Windows). */
export async function defaultInstallHost(root, { platform = process.platform, load = (url) => import(url) } = {}) {
  const hostDir = join(root, "console-host");
  if (platform !== "win32" || !existsSync(join(hostDir, "package-lock.json"))) return { skipped: true };
  const { installRuntime } = await load(pathToFileURL(join(hostDir, "runtime.mjs")).href);
  return installRuntime({ hostDir });
}
