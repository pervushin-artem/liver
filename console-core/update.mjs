// Обновление панели в один клик (запрос владельца 28.11.2026: «вышла 1.1 на GitHub —
// панель обновляется по одной кнопке, а проекты, агенты, переписки не страдают»).
//
// Версия кода — файл VERSION в корне репозитория; каждая выпущенная версия —
// аннотированная метка git vX.Y.Z, её сообщение — «что нового». Панель установлена
// клоном репозитория (README), поэтому обновление — это git:
//   1. fetch меток, самая новая vX.Y.Z больше текущей — «доступно обновление»;
//   2. перед обновлением: рабочая папка кода чистая (иначе правки владельца пропали
//      бы), копия настроек панели — в <AGENT_CONSOLE_HOME>\backups\<время>-v<версия>;
//   3. переход на метку (fast-forward ветки, иначе отсоединённая метка);
//   4. зависимости моста Codex, если поменялся его package-lock и они стояли; программы
//      Liver (desktop/: Electron), если поменялся её package-lock или Electron ещё нет —
//      панель открывается только в ней. Открытую программу перед этим закрывают (её файлы
//      заняты), restart.mjs откроет её снова;
//   5. самопроверка нового кода отдельным процессом; не прошла — откат на прежнюю
//      правку, обновление считается несостоявшимся.
//
// Мелкие обновления и версии (владелец, 16.12.2026): исправление — метка того же X.Y с
// новым Z (1.1.1, 1.1.2…), его панель ставит сама и потом говорит, что исправлено; новая
// версия (1.2.0, 2.0.0) — полоса «Вышла версия» на видном месте и кнопка. checkForUpdate
// отдаёт обе: patchTag — последнее исправление своей версии, tag — самую новую версию.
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
import "./platform/exec-search.mjs"; // не искать программы в текущей папке

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SEMVER_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

/** Версия кода из VERSION ("1.0.0"); нет файла — "0.0.0". */
export function currentVersion(root = REPO_ROOT) {
  const file = join(root, "VERSION");
  if (!existsSync(file)) return "0.0.0";
  return readFileSync(file, "utf8").trim().replace(/^v/, "") || "0.0.0";
}

export function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, "").split(".").map(Number);
  const pb = String(b).replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return Math.sign(d);
  }
  return 0;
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

/**
 * Есть ли новая версия. fetch — false в тестах и при частом опросе (метки уже
 * известны). Возвращает {supported, current, latest, available, notes, tag}.
 */
export async function checkForUpdate({ root = REPO_ROOT, git = defaultGit(root), fetch = true } = {}) {
  const current = currentVersion(root);
  if (!(await isGitInstall(root, git))) return { supported: false, current, latest: null, available: false, notes: "", tag: null };
  if (fetch) await git(["fetch", "--tags", "--quiet", "origin"], { timeoutMs: 120_000 });
  const tags = (await git(["tag", "--list", "v*"])).split(/\r?\n/).filter((t) => SEMVER_TAG.test(t));
  tags.sort((a, b) => compareVersions(b, a));
  const tag = tags[0] ?? null;
  const latest = tag ? tag.slice(1) : null;
  const available = Boolean(latest && compareVersions(latest, current) > 0);
  const notesOf = async (t) => {
    try { return (await git(["tag", "--list", t, "--format=%(contents)"])).replace(/-----BEGIN PGP SIGNATURE-----[\s\S]*$/, "").trim(); } catch { return ""; }
  };
  // Новее текущей, той же X.Y — исправления; «что исправлено» — все они, от нового к старому.
  const patches = tags.filter((t) => sameLine(t, current) && compareVersions(t, current) > 0);
  const patchTag = patches[0] ?? null;
  const patchNotes = (await Promise.all(patches.map(async (t) => {
    const text = await notesOf(t);
    return text ? `${t.slice(1)}\n${text}` : "";
  }))).filter(Boolean).join("\n\n");
  const notes = available ? (patchTag === tag ? patchNotes : await notesOf(tag)) : "";
  // release — вышла новая X.Y (полоса и кнопка); patch — только исправления (ставятся сами).
  const kind = !available ? null : patchTag === tag ? "patch" : "release";
  return { supported: true, current, latest, available, notes, tag: available ? tag : null, kind, patchTag, patchVersion: patchTag?.slice(1) ?? null, patchNotes };
}

/** Одна ли линия версий (X.Y): 1.1.3 и 1.1.0 — да, 1.2.0 и 1.1.9 — нет. */
export function sameLine(a, b) {
  const [ma, na] = String(a).replace(/^v/, "").split(".");
  const [mb, nb] = String(b).replace(/^v/, "").split(".");
  return ma === mb && na === nb;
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
 * Перейти на версию tag. Возвращает {from, to, backup}. Бросает TextError с понятной
 * причиной. При любом сбое возвращаются и код, и библиотеки моста Codex, а «вернулись»
 * говорится, только когда это проверено. До 30.11.2026 библиотеки оставались от новой
 * версии, неудачный откат выдавался за успешный, а прерванный переход не откатывался
 * (находка независимой проверки).
 */
export async function applyUpdate(tag, {
  env = process.env, root = REPO_ROOT, git = defaultGit(root), selfCheck = () => defaultSelfCheck(root),
  installDeps = () => defaultInstallDeps(root), installDesktop = () => defaultInstallDesktop(root), now = new Date(),
  prepareParts = (target) => defaultPrepareParts(target, { env, git }),
  installHost = () => defaultInstallHost(root),
  desktopInstalled = () => existsSync(electronBinary(join(root, "desktop"))),
} = {}) {
  if (!SEMVER_TAG.test(String(tag))) throw new TextError("update.bad_tag", { tag });
  if (!(await isGitInstall(root, git))) throw new TextError("update.not_git");
  const from = currentVersion(root);
  if (compareVersions(tag, from) <= 0) throw new TextError("update.not_newer", { tag, current: from });
  try { await git(["rev-parse", "--verify", `${tag}^{commit}`]); } catch { throw new TextError("update.no_tag", { tag }); }
  const dirty = await git(["status", "--porcelain", "--untracked-files=no"]);
  if (dirty) throw new TextError("update.dirty");
  let branch = "";
  try { branch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"]); } catch { branch = ""; }
  // Свои правки кода, сохранённые коммитами (форк, доработка под себя): новая версия
  // не продолжает их историю. Кнопка их не перетирает — слить версию с ними может
  // только человек (git merge), и панель говорит об этом прямо.
  if (branch) {
    try { await git(["merge-base", "--is-ancestor", "HEAD", tag]); }
    catch { throw new TextError("update.diverged", { tag }); }
  }

  // Части, которые панель ставит сама (распознавание голоса), — новой версии и до перехода:
  // «обновлено» значит обновлено всё. Не встали (нет сети) — версия не меняется вовсе.
  try { await prepareParts(tag); }
  catch (error) { throw new TextError("update.parts_failed", { tag, error: partsErrorText(error, env) }); }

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
      throw new TextError("update.rollback_failed", { tag, current: from, command: `git ${rollbackCommand.filter((a) => a !== "--quiet").join(" ")}` });
    }
    for (const part of parts.filter((p) => p.touched)) {
      try { await part.install(); } catch { throw new TextError("update.rollback_deps_failed", { tag, current: from }); }
    }
    throw new TextError(doneKey, { tag, current: from });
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
  return { from, to: currentVersion(root), backup };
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
  const run = ensure ?? (await import("./voice-runtime.mjs")).ensureVoice;
  try { return await run({ env, parts }); }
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
