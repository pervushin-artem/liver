// Обновление панели в один клик: проекты, агенты и переписки не страдают.
//
// Версия кода — номер правки: последняя метка выпуска vX.Y.Z плюс правки main после неё
// (console-core/code-version.mjs): каждая мелкая правка — +0.0001.
// Обновления — правки ветки main на GitHub (UPDATE_REF), а не только метки: установщики
// собираются изредка, а человек с любого из них получает кнопкой всё до последней правки.
// Панель установлена клоном репозитория (README, установщик кладёт .git), поэтому обновление — git:
//   1. fetch main и меток v* (FETCH_ARGS); вершина main не в истории копии — «доступно
//      обновление». main на GitHub переписали, а своих правок у копии нет (noOwnCommits) —
//      тоже доступно: вершина ставится поверх;
//   2. перед обновлением: рабочая папка кода чистая (иначе правки владельца пропали
//      бы), копия настроек панели — в <AGENT_CONSOLE_HOME>\backups\<время>-v<версия>
//      (хранятся последние 10);
//   3. новые библиотеки — рядом, прежние работают (update-libs.mjs): моста Codex, если поменялся его
//      package-lock и они стояли; программы Liver (desktop/: Electron), если поменялся её
//      package-lock или Electron ещё нет — панель открывается только в ней;
//   4. запись «идёт обновление» (update-journal.mjs): с неё и до конца шага 7 обрыв в любом месте —
//      питание, убитый процесс — возвращает прежнюю версию целиком (update-recover.mjs). Всё, чему
//      нужны сеть и место, уже сделано;
//   5. переход на правку (fast-forward ветки, иначе отсоединённая правка; переписанный main — reset);
//   6. библиотеки подменяются переименованием: сначала мост Codex, потом программа — её открытое окно
//      перед этим закрывают (файлы заняты). Встало — окно откроет restart.mjs, не встало —
//      applyUpdate, и причину человек увидит в нём (noteProblem). Новая программа пробуется запуском;
//   7. самопроверка нового кода отдельным процессом; прошла — запись удаляется, не прошла — откат
//      на прежнюю правку (update-restore.mjs), обновление считается несостоявшимся. Панель, которая после
//      этого перезапустится (trial), ещё и испытывает версию: не подтвердила, что работает, — вернётся прежняя
//      (update-trial.mjs).
//
// Мелкие обновления и версии (номера x.yyyy — console-core/version.mjs): мелкое обновление — шаг внутри своего старшего номера
// (1.3052 → 1.3060), его панель ставит по настройке автообновления и потом говорит, что
// нового; новая версия (смена старшего номера, 2.0000) — полоса «Вышла версия» и кнопка.
// checkForUpdate отдаёт обе: patchTarget — последняя правка своего старшего номера, target —
// вершину main. «Что нового» — строки правок с их номерами и слова меток выпусков.
// Данные агентов (реестр, токены, доступ, роли, переписки) живут вне репозитория
// (docs/КОНФИГУРАЦИЯ.md) — обновление кода их не касается. Копия настроек — на
// случай, если новая версия переведёт их в новый формат, а владелец захочет назад.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { electronBinary, refreshLauncher } from "../install/install-desktop.mjs";
import { readFleetStatus } from "./agent-status.mjs";
import { closeDesktopApp } from "./desktop-app.mjs";
import { flushDir, flushPaths, flushTree } from "./disk-flush.mjs";
import { retryTransient } from "./fsutil.mjs";
import { readHeadless, readLanguage, TextError, translator } from "./i18n.mjs";
import { consoleHome } from "./paths.mjs";
import { currentVersion as versionOf, describeArgs, versionFromDescribeText } from "./code-version.mjs";
import { gitProxyEnv, gitReason, gitRunner, isNetworkError } from "./git-exec.mjs";
import { closeUpdateRecord, leaveUpdateDir, libsDir, newUpdateId, noteProblem, openUpdateDir, openUpdateRecord, settleProblem, sweepUpdateDir, takeUpdateLock, updatePaths } from "./update-journal.mjs";
import { exportTree, lockIn, stageLibs, swapLibs } from "./update-libs.mjs";
import { openProgram, recoverUpdate, waitFor } from "./update-recover.mjs";
import { GIT_TO_DISK, changedPaths, restoreCommand, restorePrevious } from "./update-restore.mjs";
import { beginTrial } from "./update-trial.mjs";
import { compareVersions, encodeVersion, formatVersion, isSmallStep, parseVersion, SEMVER_TAG, versionFile } from "./version.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке
import { consoleHostSupported } from "./platform/consoles.mjs";
import { nodeChildEnv, npmCommand } from "./platform/programs.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export { compareVersions, formatVersion };

/** Откуда приходят обновления: ветка main на GitHub (каждая её правка — +0.0001). */
const UPDATE_REF = "refs/remotes/origin/main";
/** Сколько ждать замок, прежде чем сказать «другое обновление ещё идёт». */
const LOCK_WAIT_MS = 2000;
/** Правка, на которую обновляться: полный sha (SHA-1 или SHA-256). */
const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** «Что нового»: не больше строк правок (дальше — «…и ещё N»). */
const NOTES_MAX = 40;
/** Копий настроек перед обновлением хранится столько, самые старые удаляются. */
const BACKUPS_KEPT = 10;
/** Папка копии настроек: <время ISO, «:» и «.» заменены на «-»>-v<версия> (backupSettings). */
const BACKUP_DIR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-v[0-9A-Za-z.+-]+$/;
/**
 * Что приносит проверка: ветка main и метки выпусков, обе — с заменой (+) и чисткой (--prune):
 * пересозданная метка или удалённая на GitHub не ломают fetch навсегда («would clobber
 * existing tag»), ветки — только main (чужая ветка с конфликтом имён не мешает). Без
 * --prune-tags: он добавил бы refs/tags/*:refs/tags/* без «+» — все метки, и снова отказ на
 * пересозданной; --prune с явной строкой меток чистит как раз v* (git 2.25+). --no-tags — не
 * подтягивать прочие метки к пришедшим правкам.
 */
const FETCH_ARGS = ["fetch", "--quiet", "--no-tags", "--prune", "origin", `+refs/heads/main:${UPDATE_REF}`, "+refs/tags/v*:refs/tags/v*"];

/** Версия кода: метка выпуска + правки после неё (code-version.mjs), иначе VERSION. "1.3052.0". */
export function currentVersion(root = REPO_ROOT) {
  return versionOf(root);
}

const run = promisify(execFile);

// Асинхронно: проверка ходит в сеть (fetch), а сервер панели не должен замирать на ней. Свой
// git установки, без настроек человека, меняющих вывод (git-exec.mjs).
const defaultGit = (root) => gitRunner(root);

/**
 * Клон ли папка: {ok} или {ok: false, problem?}. problem — почему git её не читает, хотя .git
 * есть (чужой владелец папки — «dubious ownership», испорченный .git): это не «установлено без git».
 */
async function gitInstallState(root, git) {
  if (!existsSync(join(root, ".git"))) return { ok: false };
  try { return (await git(["rev-parse", "--is-inside-work-tree"])) === "true" ? { ok: true } : { ok: false, problem: "not a work tree" }; }
  catch (error) {
    if (error?.code === "ENOENT") return { ok: false };   // git нет вовсе — «установлено не через git»
    return { ok: false, problem: gitReason(error) || String(error?.message ?? error) };
  }
}

/** Установлена ли панель клоном git (иначе обновление по кнопке недоступно). */
async function isGitInstall(root = REPO_ROOT, git = defaultGit(root)) {
  return (await gitInstallState(root, git)).ok;
}

/**
 * fetch ветки обновлений и меток (FETCH_ARGS). Сбой — TextError с offline: true (нет сети:
 * панель повторит скоро) или offline: false (иное — причина словами git; само не пройдёт,
 * повтор через сутки). LC_ALL=C — слова git по-английски, их разбирает isNetworkError.
 */
async function fetchUpdates(git, env = {}) {
  try { await git(FETCH_ARGS, { timeoutMs: 120_000, env: { LC_ALL: "C", ...env } }); }
  catch (error) {
    const offline = isNetworkError(error);
    const failure = new TextError(offline ? "update.offline" : "update.fetch_failed", { error: gitReason(error) });
    failure.offline = offline;
    throw failure;
  }
}

/**
 * У копии нет своих правок относительно target: каждая правка истории HEAD — в target, под
 * меткой выпуска v* или была вершиной или в истории origin/main (журнал ссылки
 * refs/remotes/origin/main, без своих отправок). Только тогда переписанный main можно взять поверх (reset): чужого
 * это не сотрёт. Журнал недоступен или правка пропала — «не доказано», то есть false.
 */
async function noOwnCommits(git, target) {
  let old = [];
  // Кроме записей «update by push»: свои правки, отправленные этой копией в main, остаются своими.
  try {
    old = (await git(["reflog", "show", "--format=%H %gs", UPDATE_REF, "--"])).split(/\r?\n/)
      .filter((line) => !/^\S+ update by push/.test(line)).map((line) => line.split(" ")[0]).filter((sha) => COMMIT_RE.test(sha));
  } catch { old = []; }
  const base = ["rev-list", "--ignore-missing", "HEAD", "--not", target, "--tags=v[0-9]*"];
  // Частями: у копии, которая годами проверяет обновления, журнал длинный, а строка команды
  // Windows — не больше 32 тысяч знаков. Своё — то, что не исключила ни одна часть.
  const chunks = [];
  for (let i = 0; i < old.length; i += 300) chunks.push(old.slice(i, i + 300));
  if (!chunks.length) chunks.push([]);
  let left = null;
  for (const chunk of chunks) {
    let lines;
    try { lines = (await git([...base, ...chunk])).split(/\r?\n/).filter(Boolean); } catch { return false; }
    left = left === null ? new Set(lines) : new Set(lines.filter((sha) => left.has(sha)));
    if (!left.size) return true;
  }
  return false;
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
  // Номера цели нет (её история без меток) — строки без номеров.
  let number = latest;
  const shown = [];
  for (const line of lines.slice(0, NOTES_MAX)) {
    const cut = line.indexOf(" ");
    const sha = line.slice(0, cut);
    const subject = line.slice(cut + 1).trim();
    const head = number ? `${formatVersion(number)} — ${subject}` : subject;
    shown.push(tagNotes.has(sha) ? `${head}\n${tagNotes.get(sha)}` : head);
    if (!number) continue;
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
 * main на GitHub (UPDATE_REF); её у копии нет — самая новая метка выпуска. Новое ли —
 * решает история git (цель не в прошлом этой копии), а не номера: номера — для показа и для
 * выбора «мелкое или новая версия». Возвращает {supported, current, latest, available, notes,
 * count, target, kind, rewritten, patchTarget, patchVersion, patchNotes, patchCount}: target —
 * правка (sha), на которую обновляться; kind — patch (мелкое, в своём старшем номере: кнопкой или
 * само) или release (новый старший номер, только кнопкой); при release patchTarget — последняя
 * правка своего старшего номера, если она новее стоящей. latest — null, если номер цели не
 * узнать (её история без меток): обновление всё равно есть, только кнопкой. rewritten — main на
 * GitHub переписали (сдвинули назад или заменили историю), а своих правок у копии нет
 * (noOwnCommits): обновление ставит его вершину поверх, только кнопкой. Не клон — supported:
 * false и problem, если .git есть, но git его не читает. fetch не прошёл — бросает (fetchUpdates).
 */
export async function checkForUpdate({ root = REPO_ROOT, git = defaultGit(root), fetch = true, proxyEnv = () => gitProxyEnv({ git }) } = {}) {
  const none = { latest: null, available: false, notes: "", count: 0, target: null, kind: null, rewritten: false, patchTarget: null, patchVersion: null, patchNotes: "", patchCount: 0 };
  const install = await gitInstallState(root, git);
  if (!install.ok) return { supported: false, current: currentVersion(root), ...none, ...(install.problem ? { problem: install.problem } : {}) };
  if (fetch) await fetchUpdates(git, await proxyEnv());
  const current = (await versionOfRef(git, "HEAD")) ?? versionFile(root);
  const commitOf = async (ref) => { try { return await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]); } catch { return null; } };
  let target = await commitOf(UPDATE_REF);
  if (!target) {
    const tags = (await git(["tag", "--list", "v*"])).split(/\r?\n/).filter((t) => SEMVER_TAG.test(t)).sort((a, b) => compareVersions(b, a));
    target = tags[0] ? await commitOf(tags[0]) : null;
  }
  if (!target) return { supported: true, current, ...none };
  const latest = await versionOfRef(git, target);
  if (target === (await commitOf("HEAD"))) return { supported: true, current, ...none, latest };
  const behind = await isAncestor(git, target, "HEAD");   // цель уже в истории копии
  const onTop = await isAncestor(git, "HEAD", target);     // цель продолжает историю копии
  if (!onTop && await rewrittenUpdate(git, target)) {
    const notes = behind ? "" : await notesBetween(git, target, latest);
    return { supported: true, current, latest, available: true, notes, count: behind ? 0 : await countBetween(git, target), target, kind: "release", rewritten: true, patchTarget: null, patchVersion: null, patchNotes: "", patchCount: 0 };
  }
  // Цель уже в истории копии (стоит она или новее) — обновлять нечем, какие бы ни были номера.
  if (behind) return { supported: true, current, ...none, latest };
  // Номер цели не узнать — обновление есть, но только кнопкой (мелкое оно или нет, неизвестно).
  const kind = latest && isSmallStep(latest, current) ? "patch" : "release";
  let patchTarget = kind === "patch" ? target : null;
  if (kind === "release" && latest) {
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
  return { supported: true, current, latest, available: true, notes, count, target, kind, rewritten: false, patchTarget, patchVersion, patchNotes, patchCount };
}

/** Цель — вершина ветки обновлений, а копия на ней не продолжается, но своих правок у неё нет. */
async function rewrittenUpdate(git, target) {
  let tip = null;
  try { tip = await git(["rev-parse", "--verify", "--quiet", `${UPDATE_REF}^{commit}`]); } catch { tip = null; }
  return tip === target && noOwnCommits(git, target);
}

/**
 * Копия настроек панели (файлы верхнего уровня AGENT_CONSOLE_HOME) перед обновлением. Хранятся
 * последние BACKUPS_KEPT: каждая правка main — обновление, и копии иначе копились бы без конца.
 * Удаляются только папки ровно такого вида (BACKUP_DIR_RE) — что владелец положил в backups сам, остаётся.
 */
export function backupSettings(env, version, now = new Date()) {
  const home = consoleHome(env);
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const backups = join(home, "backups");
  const dir = join(backups, `${stamp}-v${version}`);
  mkdirSync(dir, { recursive: true });
  if (existsSync(home)) {
    for (const entry of readdirSync(home, { withFileTypes: true })) {
      if (entry.isFile() && /\.(json|txt)$/i.test(entry.name)) cpSync(join(home, entry.name), join(dir, entry.name));
    }
  }
  // Имя начинается с времени ISO — по имени и порядок. Только что сделанная остаётся в любом
  // случае (часы могли уйти назад), из прежних — самые новые.
  const made = `${stamp}-v${version}`;
  const old = readdirSync(backups, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== made && BACKUP_DIR_RE.test(e.name)).map((e) => e.name).sort();
  for (const name of old.slice(0, Math.max(0, old.length - (BACKUPS_KEPT - 1)))) {
    try { rmSync(join(backups, name), { recursive: true, force: true }); } catch { /* занята — уберётся в следующий раз */ }
  }
  return dir;
}

/** Самопроверка нового кода: ядро и сервер панели импортируются в отдельном процессе. */
async function defaultSelfCheck(root) {
  await run(process.execPath, ["--input-type=module", "-e", "await import('./console-core/index.mjs'); await import('./web-panel/server.mjs');"], {
    cwd: root, windowsHide: true, timeout: 60_000, env: nodeChildEnv(),
  });
}

const npmCi = (cwd) => run(npmCommand().program, ["ci", "--no-audit", "--no-fund"], {
  cwd, windowsHide: true, timeout: 600_000, shell: npmCommand().shell,
});

/** Библиотеки части dir — в папку cwd рядом с программой (stageLibs). */
async function defaultInstallLibs(dir, cwd) {
  await npmCi(cwd);
  // Бывает, что npm не скачивает сам Electron (скрипты установки отключены) — докачать.
  if (dir === "desktop" && !existsSync(electronBinary(cwd))) {
    await run(process.execPath, [join(cwd, "node_modules", "electron", "install.js")], { cwd, windowsHide: true, timeout: 600_000, env: nodeChildEnv() });
  }
  if (dir === "desktop") await defaultCheckDesktop(cwd);
}

/** Программа окна запускается: файл на месте, библиотеки системы находятся. Окна не открывает. */
async function defaultCheckDesktop(appDir) {
  await run(electronBinary(appDir), ["-e", "process.exit(0)"], { windowsHide: true, timeout: 60_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
}

/** Открытая программа Liver держит файлы Electron: перед подменой она закрывается. → была ли открыта. */
async function defaultCloseDesktop(root) {
  const { closed, left } = await closeDesktopApp({ appDir: join(root, "desktop") });
  if (!left.length) return closed.length > 0;
  throw Object.assign(new Error("Liver is still running"), { busy: true, dir: "desktop", closed: closed.length > left.length });
}

/** Причина отказа npm — его первая строка об ошибке, а не «Command failed». */
function npmReason(error) {
  const lines = String(error?.stderr ?? "").split(/\r?\n/).map((line) => line.replace(/^npm (?:error|ERR!)\s*/, "").trim()).filter((line) => line && !/^(?:code|errno|syscall|path)\b/.test(line));
  return (lines[0] ?? String(error?.message ?? error).split(/\r?\n/)[0]).slice(0, 300);
}

/**
 * Перейти на правку target: sha, который дала checkForUpdate (правка ветки обновлений
 * UPDATE_REF или метки выпуска), или метка vX.Y.Z. Возвращает {from, to, backup}. Бросает
 * TextError с понятной причиной. При любом сбое возвращаются и код, и библиотеки, а «вернулись»
 * говорится, только когда это проверено. Одно обновление на папку программы: замок общий с
 * восстановлением после обрыва, и прошлое оборванное сначала возвращается. Окно Liver закрыли, а
 * версия не встала — окно открывается снова. trial — вызвавший сейчас перезапустит панель: новая версия должна
 * подтвердить, что работает (update-trial.mjs).
 */
export async function applyUpdate(target, options = {}) {
  const { env = process.env, root = REPO_ROOT, git = defaultGit(root), openDesktop = () => openProgram(root) } = options;
  const asked = String(target ?? "");
  if (!SEMVER_TAG.test(asked) && !COMMIT_RE.test(asked)) throw new TextError("update.bad_tag", { tag: asked.slice(0, 80) });
  if (!(await isGitInstall(root, git))) throw new TextError("update.not_git");
  let release;
  // Повтор: Windows миг не даёт создать замок на месте только что удалённого, а прежний владелец — убирает папку.
  try { release = await waitFor(() => takeUpdateLock(root), LOCK_WAIT_MS, 100); } catch (error) { throw error.noAccess ? new TextError("update.no_access") : error; }
  if (!release) throw new TextError("update.busy");
  // endWatch — отпустить сторожа, когда папка обновления уже убрана; windowClosed — закрыли окно Liver.
  const state = { endWatch: null, windowClosed: false };
  let failure = null;
  try {
    try { await recoverUpdate(root, { git }); } catch (error) { throw new TextError("update.recovery_failed", { error: gitReason(error) }); }
    const done = await applyLocked(asked, { ...options, env, root, git, state });
    settleProblem(consoleHome(env));
    return done;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    leaveUpdateDir(root, release);
    // Запись осталась (возврат не удался) — сторож ждёт выхода этого процесса и попробует ещё раз.
    if (!existsSync(updatePaths(root).record)) state.endWatch?.();
    if (failure && state.windowClosed) {
      // Ответ на кнопку «Обновить» получать уже некому: окно закрыто.
      noteProblem(consoleHome(env), failure.key ?? "update.recovery_failed", failure.params ?? { error: failure.message });
      await openDesktop();
    }
  }
}

async function applyLocked(asked, {
  env, root, git, state, selfCheck = () => defaultSelfCheck(root), installLibs = defaultInstallLibs, now = new Date(),
  prepareParts = (ref) => defaultPrepareParts(ref, { env, git }),
  installHost = (ref, dir) => defaultInstallHost(ref, { root, git, dir }),
  closeDesktop = () => defaultCloseDesktop(root),
  checkDesktop = () => defaultCheckDesktop(join(root, "desktop")),
  desktopInstalled = () => existsSync(electronBinary(join(root, "desktop"))),
  trial = false,
  log = (line) => console.error(`update: ${line}`),
}) {
  const isTag = SEMVER_TAG.test(asked);
  const from = (await versionOfRef(git, "HEAD")) ?? versionFile(root);
  const named = isTag ? formatVersion(asked) : asked.slice(0, 12);
  let tag;   // дальше — sha правки: имя метки могли бы переставить между проверкой и переходом
  try { tag = await git(["rev-parse", "--verify", `${asked}^{commit}`]); } catch { throw new TextError("update.no_tag", { tag: named }); }
  // Правка — только из тех, что предлагает обновление: в ветке обновлений или под меткой выпуска.
  if (!isTag && !(await isAncestor(git, tag, UPDATE_REF))) {
    const tagged = (await git(["tag", "--points-at", tag]).catch(() => "")).split(/\r?\n/).some((t) => SEMVER_TAG.test(t));
    if (!tagged) throw new TextError("update.no_tag", { tag: named });
  }
  // Номер правки; её история без меток — номера нет, но правка из ветки обновлений ставится.
  const to = (await versionOfRef(git, tag)) ?? (isTag ? asked.slice(1) : null);
  const shownTo = to ? formatVersion(to) : named;
  const shown = { tag: shownTo, current: formatVersion(from) };
  // Новее ли — по истории: правка уже в прошлом копии — не новее, какой бы ни был номер.
  // Кроме переписанного main (rewrittenUpdate): вершина ветки обновлений, копия своих правок не имеет.
  const head = await git(["rev-parse", "HEAD"]);
  const onTop = await isAncestor(git, "HEAD", tag);
  const rewind = !onTop && tag !== head && await rewrittenUpdate(git, tag);
  if (!rewind && await isAncestor(git, tag, "HEAD")) throw new TextError("update.not_newer", shown);
  const dirty = await git(["status", "--porcelain", "--untracked-files=no"]);
  if (dirty) throw new TextError("update.dirty", { files: changedNames(dirty) });
  let branch = "";
  try { branch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"]); } catch { branch = ""; }
  // Свои правки кода, сохранённые коммитами (форк, доработка под себя): новая версия
  // не продолжает их историю. Кнопка их не перетирает — слить версию с ними может
  // только человек (git merge), и панель говорит об этом прямо.
  if (!onTop && !rewind) throw new TextError("update.diverged", { tag: shownTo, gitTag: isTag ? asked : tag });

  // Всё, чему нужны сеть и место на диске, — до перехода: «обновлено» значит обновлено всё. Не
  // встало (нет сети) — версия не меняется вовсе. Сначала части, которые панель ставит сама.
  try { await prepareParts(tag); }
  catch (error) { throw new TextError("update.parts_failed", { tag: shownTo, error: partsErrorText(error, env) }); }
  const id = newUpdateId();
  // С этого места обновление идёт: прежнее испытание (замок наш — его никто не сторожит) и остаток обновления,
  // которое оборвалось до записи, больше не нужны. Отказ выше испытания не отменяет.
  rmSync(updatePaths(root).trial, { force: true });
  sweepUpdateDir(root);
  openUpdateDir(root);
  const parts = [];
  for (const part of [
    { dir: "codex-bridge", installed: existsSync(join(root, "codex-bridge", "node_modules")), whenMissing: false },
    { dir: "desktop", installed: desktopInstalled(), whenMissing: !readHeadless(env) }, // на сервере без экрана окна нет
  ]) {
    const lock = await lockIn(git, tag, part.dir);
    const needed = part.installed ? lock !== (await lockIn(git, head, part.dir)) : part.whenMissing;
    if (!lock || !needed) continue;
    try { await stageLibs({ root, git, id, ref: tag, dir: part.dir, install: installLibs }); }
    catch (error) { throw new TextError("update.libs_failed", { tag: shownTo, error: npmReason(error) }); }
    parts.push({ dir: part.dir, lock });
  }
  // Библиотеки консолей агентов (Windows): каталог по версии встаёт рядом с прежним, возвращать нечего.
  try { await installHost(tag, join(libsDir(root, id), "console-host")); }
  catch (error) { throw new TextError("update.libs_failed", { tag: shownTo, error: npmReason(error) }); }

  const backup = backupSettings(env, from, now);
  const home = consoleHome(env);
  const changed = await changedPaths(git, head, tag);
  // Файлы вне git на месте новых — не наши: при возврате их не убирать (переход на них откажет сам).
  // Папка, которая в новой версии стала файлом, — наша: её файлы тоже в changed.
  const ours = (path) => [...changed.keys()].some((other) => other.startsWith(`${path}/`));
  const existed = [...changed].filter(([path, { status }]) => status === "A" && existsSync(join(root, path)) && !ours(path)).map(([path]) => path);
  // Восстановление словаря не читает: его слова — здесь, на языке панели.
  const t = translator(readLanguage(env));
  const texts = { failed: t("update.recovery_failed", { error: "{error}" }), busy: t("update.recovery_busy"), working: t("update.recovery_working"), access: t("update.no_access") };
  const record = { id, from: head, to: tag, current: shown.current, target: shownTo, branch, parts, existed, home, service: readFleetStatus(env).supervisor?.pid ?? null, texts };
  // Несохранённых правок нет (проверено выше), поэтому возврат чужого не стирает.
  async function rollBack(doneKey, params = {}) {
    try {
      const keepDir = join(home, "update-kept", id);
      const { moved } = await restorePrevious({ root, git, record, keepDir });
      if (moved) throw Object.assign(new Error("the code was switched by hand"), { part: "code" });
      closeUpdateRecord(root);
    } catch (error) {
      // Запись остаётся: следующий запуск программы вернёт прежнюю версию сам.
      log(`rollback: ${error.message}`);
      if (error.part === "libs") throw new TextError("update.rollback_deps_failed", shown);
      throw new TextError("update.rollback_failed", { ...shown, command: `git ${restoreCommand(record).filter((a) => a !== "--quiet").join(" ")}` });
    }
    throw new TextError(doneKey, { ...shown, ...params });
  }

  try { refreshLauncher({ repo: root }); } catch (error) { log(`launcher: ${error.message}`); }
  let failure = "update.checkout_failed";
  try {
    state.endWatch = await openUpdateRecord(root, record, { log });
    // Переписанный main — поверх (своих правок нет, рабочая папка чистая: проверено выше).
    // --keep, а не --hard: файл вне git (или скрытый skip-worktree), который вершина заменила бы, — отказ, как у merge.
    const move = branch ? (rewind ? ["reset", "--quiet", "--keep", tag] : ["merge", "--ff-only", "--quiet", tag]) : ["checkout", "--quiet", "--detach", tag];
    await git(move, { env: GIT_TO_DISK });
    failure = "update.rolled_back";
    for (const { dir } of parts) {
      if (dir === "desktop") state.windowClosed = await closeDesktop();
      swapLibs(root, id, dir);
      if (dir === "desktop") await checkDesktop();
    }
    await selfCheck();
    await flushPaths(root, changed.keys());
    if (trial) beginTrial(root); else closeUpdateRecord(root);
  } catch (error) {
    state.windowClosed ||= error.closed === true;
    // Переход мог оборваться на середине (на Windows — занятый файл).
    log(String(error.message).split(/\r?\n/)[0]);
    if (error.busy) await rollBack("update.libs_busy", { dir: error.dir });
    await rollBack(failure);
  }
  return { from, to: (await versionOfRef(git, "HEAD")) ?? versionFile(root), backup };
}

/** Имена из git status --porcelain: до пяти, дальше «…». */
function changedNames(status) {
  const names = status.split(/\r?\n/).map((line) => line.trim().replace(/^\S+\s+/, ""));
  return [...names.slice(0, 5), ...(names.length > 5 ? ["…"] : [])].join(", ");
}

/** Причина словами панели: у ошибок частей — ключ словаря (voice.error.*), а не текст. */
function partsErrorText(error, env) {
  let text = String(error?.message ?? error ?? "");
  if (error?.key) { try { text = translator(readLanguage(env))(error.key, error.params ?? {}); } catch { /* ключ как есть */ } }
  return text.split(/\r?\n/)[0].slice(0, 300);
}

/** Столько обновление ждёт программу окна: она весит несколько мегабайт. */
const SHELL_BUDGET_MS = 3 * 60_000;

/**
 * Части версии tag, которые ставит панель: voice-parts.json из этой версии (git show) — его
 * ставит ensureVoice ещё прежним кодом (формат таблицы общий). Таблицы в версии нет — ничего.
 */
export async function defaultPrepareParts(tag, { env = process.env, git, ensure, ensureFfmpeg, ensureShell } = {}) {
  // Свои программы установщика (ffmpeg): у поставленного раньше их нет — ставим по таблице версии.
  let table = null;
  try { table = JSON.parse(String(await git(["show", `${tag}:tools/package-parts.json`])).replace(/^\uFEFF/, "")); } catch { table = null; }
  if (table?.ffmpeg) {
    const runFfmpeg = ensureFfmpeg ?? (await import("./runtime-parts.mjs")).ensureBundledFfmpeg;
    await runFfmpeg({ parts: table });   // не скачалось — бросает: держит обновление, как голос
  }
  // Программа своей оболочки окна — рядом с нынешней, в папку своего номера. Обновление она не держит ничем:
  // Liver открывается и прежним окном, а не вышло сейчас — поставит запуск панели. Движок страниц Windows
  // (engine) обновление не ставит и не ждёт: он тоже за запуском панели.
  if (table?.shell && !readHeadless(env)) {
    try {
      const runShell = ensureShell ?? (await import("./window-shell.mjs")).ensureWindowShell;
      await runShell({ parts: table, env, engine: null, signal: AbortSignal.timeout(SHELL_BUDGET_MS) });
    } catch { /* почему — запишет и скажет запуск панели */ }
  }
  let text;
  try { text = await git(["show", `${tag}:console-core/voice-parts.json`]); } catch { return { skipped: "no-table" }; }
  let parts;
  try { parts = JSON.parse(String(text).replace(/^\uFEFF/, "")); } catch { return { skipped: "bad-table" }; }
  const runVoice = ensure ?? (await import("./voice-runtime.mjs")).ensureVoice;
  // Видеокарту (необязательную) решит запуск новой версии: обновление её не ждёт.
  try { return await runVoice({ env, parts, gpu: { skip: true } }); }
  catch (error) {
    // Держит обновление только то, что пройдёт само: не дала сеть. Не тот файл, сборка не запустилась
    // на этой машине, мало места, нет сборки — обновлению не мешает: панель скажет об этом в
    // настройках и повторит при запуске (ensureVoice), а обновления не встанут навсегда.
    if (error?.key === "voice.error.download_failed" && error.passing !== false) throw error;
    return { skipped: error?.key ?? "failed" };
  }
}

/**
 * Библиотеки консолей агентов правки ref (console-host/runtime.mjs; только Windows): её код — в папке
 * dir, библиотеки — сразу на место, в свой каталог по версии. Отдельным процессом Node: в этом модули
 * ядра прежней версии, и новый runtime.mjs получил бы их вместо своих.
 */
export async function defaultInstallHost(ref, { root, git, dir, platform = process.platform }) {
  if (!consoleHostSupported(platform) || !(await lockIn(git, ref, "console-host"))) return { skipped: true };
  const src = join(dir, "src");
  await exportTree(git, ref, src, ["console-host", "console-core"]);
  const hostDir = join(src, "console-host");
  const code = `const m = await import(${JSON.stringify(pathToFileURL(join(hostDir, "runtime.mjs")).href)});
    const { basename, join } = await import("node:path");
    const name = basename(m.runtimeDir(${JSON.stringify(hostDir)}));
    if (!m.runtimeReady(join(${JSON.stringify(join(root, "console-host", "runtime"))}, name))) await m.installRuntime({ hostDir: ${JSON.stringify(hostDir)} });
    process.stdout.write(JSON.stringify({ name, pid: process.pid }));`;
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", code], { cwd: src, windowsHide: true, timeout: 900_000, env: nodeChildEnv() });
  const result = JSON.parse(String(stdout).trim().split(/\r?\n/).pop());
  const ready = join(hostDir, "runtime", result.name);
  const place = join(root, "console-host", "runtime", result.name);
  if (existsSync(ready)) {
    await flushTree(ready); // отметка «готово» не должна пережить пропажу питания без самих библиотек
    rmSync(place, { recursive: true, force: true }); // недоделанный остаток: готовый не переставлялся бы
    mkdirSync(dirname(place), { recursive: true });
    retryTransient(() => renameSync(ready, place), { attempts: 25, stepMs: 40, budgetMs: 10_000 });
    flushDir(dirname(place));
  }
  return result;
}
