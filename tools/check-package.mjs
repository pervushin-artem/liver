// Проверка установочного файла на чистой машине (.github/workflows/release.yml): Liver уже
// поставлен им, и всё делается программами, которые он принёс, с PATH без Node, git и bun.
// Запускается Node из самой установки. Только для CI: поднимает панель и ставит Claude Code.
//
//   <Liver>/app/runtime/node/… tools/check-package.mjs installed | uninstalled
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { accessSync, constants, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

if (!process.env.CI) throw new Error("только для CI");
const win = process.platform === "win32";
const base = join({ win32: process.env.ProgramFiles, darwin: "/Applications" }[process.platform] ?? "/opt", "Liver");
const [app, data] = [join(base, "app"), join(base, "data")];

if (process.argv[2] === "uninstalled") {
  assert.ok(!existsSync(app), "программа осталась");
  assert.ok(existsSync(join(data, "panel")), "данные должны остаться");
  if (win) {
    assert.ok(!existsSync(join(homedir(), "Desktop", "Liver.lnk")), "ярлык остался");
    assert.doesNotMatch(execFileSync(join(process.env.SystemRoot, "System32", "schtasks.exe"), ["/query", "/fo", "csv", "/nh"], { windowsHide: true, encoding: "latin1" }), /"\\Liver\\/, "задачи Планировщика остались");
  }
  console.log("ok: удалено, данные на месте");
  process.exit(0);
}

process.env.PATH = win ? ["System32", "", "System32\\WindowsPowerShell\\v1.0"].map((d) => join(process.env.SystemRoot, d)).join(";") : "/usr/bin:/bin:/usr/sbin:/sbin";
assert.equal(process.execPath.toLowerCase(), join(app, "runtime", "node", ...(win ? ["node.exe"] : ["bin", "node"])).toLowerCase());
accessSync(app, constants.W_OK);
assert.equal(JSON.parse(readFileSync(join(data, "liver-data.json"), "utf8")).layout, 2);
if (!win) assert.equal(statSync(base).mode & 0o777, 0o700, "данные видны другим пользователям");
else {
  const rights = execFileSync("powershell.exe", ["-NoProfile", "-Command", `[IO.Directory]::GetAccessControl('${base}').Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value }`], { windowsHide: true, encoding: "utf8" });
  assert.match(rights, /S-1-5-18/);
  assert.doesNotMatch(rights, /S-1-1-0\b|S-1-5-11\b|S-1-5-32-545\b/, "данные видны другим пользователям");
}
// Установка закончилась на нынешнем main (install/finish-install.mjs). Собрано из ветки впереди него — дальше
// проверяется собранная правка: она в git копии есть, программы в runtime — из установщика.
{
  const git = (...args) => execFileSync(join(app, win ? "runtime/git/cmd/git.exe" : "runtime/bin/git"), args, { windowsHide: true, cwd: app, encoding: "utf8" }).trim();
  const built = process.env.GITHUB_SHA;
  if (built && git("rev-list", "--count", `HEAD..${built}`) !== "0") {
    console.log(`код установки: ${git("rev-parse", "HEAD")} → собранная правка ${built}`);
    git("reset", "-q", "--hard", built);
  }
}
const load = (path) => import(pathToFileURL(join(app, path)).href);
const { electronBinary, launcherPlan, desktopFolder } = await load("install/install-desktop.mjs");
const plan = launcherPlan({ ...(desktopFolder() ? { desktopDir: desktopFolder() } : {}) });
assert.ok(existsSync(plan.path), `нет значка ${plan.path}`);

// Свои программы работают, и найдутся именно они.
const { bundledPath } = await load("console-core/platform/bundled.mjs");
assert.ok(process.env.PATH.includes(join(app, "runtime")), "runtime не попал в PATH");
assert.equal(bundledPath(process.env.PATH), process.env.PATH, "повторно не добавляется");
const own = win
  ? { git: "runtime/git/cmd/git.exe", bun: "runtime/bun/bun.exe", ffmpeg: "runtime/ffmpeg/ffmpeg.exe", ffprobe: "runtime/ffmpeg/ffprobe.exe" }
  : { git: "runtime/bin/git", bun: "runtime/bin/bun", tmux: "runtime/bin/tmux", ffmpeg: "runtime/bin/ffmpeg", ffprobe: "runtime/bin/ffprobe", ...(process.platform === "darwin" ? { cliclick: "runtime/bin/cliclick" } : {}) };
const versionArg = { tmux: "-V", cliclick: "-V", ffmpeg: "-version", ffprobe: "-version" };
for (const [name, path] of Object.entries(own)) {
  const result = spawnSync(join(app, path), [versionArg[name] ?? "--version"], { windowsHide: true, encoding: "utf8" });
  assert.equal(result.status, 0, `${name}: ${result.stderr || result.error}`);
  console.log(`${name}: ${result.stdout.trim().split(/\r?\n/)[0]}`);
}
// ffmpeg и ffprobe находятся по имени — так их зовут роутер, мост, плагин и расшифровка голоса.
// PATH — только свои папки: на машине проверки может стоять и системный ffmpeg.
const ownEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "PATH"));
ownEnv.PATH = bundledPath("");
for (const name of ["ffmpeg", "ffprobe"]) {
  const result = spawnSync(name, ["-version"], { windowsHide: true, encoding: "utf8", env: ownEnv });
  assert.equal(result.status, 0, `${name} по PATH: ${result.stderr || result.error}`);
}
assert.ok(existsSync(join(app, "runtime", "NOTICE-ffmpeg.txt")), "нет лицензии ffmpeg");
// Настройки → «Лицензии» видят тексты панели и ffmpeg в самой установке.
const { readNotices } = await import(pathToFileURL(join(app, "console-core", "notices.mjs")).href);
const { webviewByInstaller } = await import(pathToFileURL(join(app, "console-core", "platform", "webview2.mjs")).href);
const notices = readNotices().map((n) => n.name);
console.log(`лицензии в установке: ${notices.join(", ")}`);
for (const name of ["Liver", "ffmpeg", "Liver window", ...(webviewByInstaller() ? ["Microsoft WebView2"] : [])]) assert.ok(notices.includes(name), `нет лицензии ${name} в окне «Лицензии»`);
// Установка дошла до последней правки main (install/finish-install.mjs): пометки «не закончена» нет.
assert.ok(!existsSync(join(data, "panel", "install-update.json")), "установка не доведена до последней правки");
// Обновление: git из установки видит GitHub по https, файлы не считаются изменёнными.
const git = (...args) => execFileSync(join(app, own.git), args, { windowsHide: true, cwd: app, encoding: "utf8" }).trim();
assert.equal(git("status", "--porcelain"), "");
git("fetch", "--tags", "--quiet", "origin");
const { checkForUpdate } = await load("console-core/update.mjs");
assert.equal((await checkForUpdate({ root: app, fetch: false })).supported, true);
const { bundledCodexPath } = await load("console-core/platform/codex-binary.mjs");
console.log(execFileSync(bundledCodexPath(), ["--version"], { windowsHide: true, encoding: "utf8" }).trim());

// Распознавание голоса приехало с установщиком: ставится из него, сеть не нужна.
{
  const { ensureVoice, voiceStatus } = await load("console-core/voice-runtime.mjs");
  const noNetwork = async () => { throw new Error("установка распознавания пошла в сеть"); };
  const result = await ensureVoice({ fetchImpl: noNetwork });
  assert.ok(result.installed || result.skipped === "current", JSON.stringify(result));
  assert.equal(voiceStatus().state, "installed");
}

// Программа своей оболочки окна приехала с установщиком вместе с движком страниц и годится на этой машине,
// сеть не нужна. Пропала (или копию обновил код, который о ней не знает) — запуск панели докачивает её.
{
  const { ensureWindowShell } = await load("console-core/window-shell.mjs");
  const noNetwork = async () => { throw new Error("программа окна пошла в сеть"); };
  const placed = await ensureWindowShell({ fetchImpl: noNetwork });
  assert.equal(placed.state, "ready", JSON.stringify(placed));
  rmSync(join(app, "runtime", "shell"), { recursive: true });
  const again = await ensureWindowShell();
  assert.equal(again.state, "ready", JSON.stringify(again));
  console.log(`окно: своя оболочка ${again.version}, движок ${again.engine}`);
}

// Своим ffmpeg: кружок собирается (в сборке LGPL нет libx264 — годится следующий кодировщик), а
// звук m4a идёт в whisper.cpp через WAV, не в Python.
{
  const dir = mkdtempSync(join(process.env.RUNNER_TEMP, "liver-media-"));
  try {
    const clip = join(dir, "clip.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=10:duration=2", "-c:v", "mpeg4", clip], { windowsHide: true });
    const { videoNoteFromSnapshot } = await load("console-core/video-note.mjs");
    const note = await videoNoteFromSnapshot({ bytes: readFileSync(clip), fileName: "clip.mp4" });
    assert.equal(note.length, 640);
    const audio = join(dir, "a.m4a");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "aac", audio], { windowsHide: true });
    const { transcribeVoice } = await load("codex-bridge/voice-transcriber.mjs");
    const heard = await transcribeVoice(audio, { python: join(dir, "нет-python") }).then(() => "", (error) => error.message);
    assert.doesNotMatch(heard, /Python|faster-whisper/, "m4a ушёл в Python, а не в whisper.cpp");
    console.log(`m4a: ${heard || "расшифровано"}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// Новая установка, окно никто не выбирал: Liver открывается как значком, окно берёт своя оболочка, Electron выходит.
// Второй запуск и выбор прежнего окна второго окна не открывают. Сломанная программа — окно Electron и причина.
{
  const { openProgram } = await load("console-core/update-recover.mjs");
  const { closeDesktopApp, desktopAppPids } = await load("install/install-desktop.mjs");
  const { listShellPids } = await load("console-core/platform/desktop-processes.mjs");
  const { readNewWindow, writeNewWindow } = await load("console-core/i18n.mjs");
  const { ensureWindowShell, placedShell, windowShellStatus } = await load("console-core/window-shell.mjs");
  const { retryBusy } = await load("console-core/fsutil.mjs");
  const { windowsProgram } = await load("console-core/platform/exec-search.mjs");
  const { windowsPowerShellEnv } = await load("console-core/winps.mjs");
  const pause = (ms) => new Promise((later) => { setTimeout(later, ms); });
  // Второй запуск успевает дойти до окна; на Windows он сначала узнаёт свои права и права Проводника (desktop/rights.mjs).
  const SECOND_START_MS = win ? 12_000 : 3_000;
  const settled = (shells, electron) => () => listShellPids(app).length === shells && (desktopAppPids({}).length > shells) === electron;
  const until = async (what, ready) => {
    for (const limit = Date.now() + 120_000; !ready();) {
      const log = join(shellProfile, "window.log");
      assert.ok(Date.now() < limit, `${what}: окна ${desktopAppPids({})}, оболочка ${listShellPids(app)}, ${JSON.stringify(windowShellStatus())}\n${existsSync(log) ? readFileSync(log, "utf8") : "журнала окна нет"}`);
      await new Promise((later) => { setTimeout(later, 1_000); });
    }
    console.log(`ok: ${what}`);
  };
  const shellProfile = (await load("console-core/platform/desktop.mjs")).shellProfileDir();
  const close = async () => assert.deepEqual((await closeDesktopApp({})).left, [], "окно не закрылось");
  assert.equal(readNewWindow(process.env), true, "новое окно — без выбора человека");
  await openProgram(app);
  await until("окно открыла своя оболочка", settled(1, false));
  const [first] = listShellPids(app);
  await openProgram(app);
  await pause(SECOND_START_MS);
  await until("второй запуск — то же окно", settled(1, false));
  writeNewWindow(process.env, false);
  await openProgram(app);
  await pause(SECOND_START_MS);
  await until("выбрано прежнее, открыто новое — второго окна нет", settled(1, false));
  assert.deepEqual(listShellPids(app), [first]);
  await close();
  await openProgram(app, ["--hidden"]);
  await new Promise((later) => { setTimeout(later, 5_000); }); // Electron виден сразу, а передать окно успел бы позже
  await until("выбрано прежнее — окно Electron", settled(0, true));
  await close();
  writeNewWindow(process.env, true);
  await openProgram(app, ["--hidden"]);
  await until("запуск значком — тоже своя оболочка", settled(1, false));
  await close();
  const fellBack = () => windowShellStatus().reason === "window" && settled(0, true)();
  const again = async () => { await close(); assert.equal((await ensureWindowShell({ fresh: true })).state, "ready", "«Проверить снова» ставит программу заново"); rmSync(runsFile, { force: true }); };
  // Неудача сосчитана, и окно открыто прежнее: Electron на экране и до неё, поэтому одних процессов мало.
  const runsFile = join(shellProfile, "runs.json");
  const counted = () => existsSync(runsFile) && JSON.parse(readFileSync(runsFile, "utf8")).strikes.length === 1 && settled(0, true)();
  const secondTime = async (what) => { await close(); assert.equal(windowShellStatus().state, "ready", "одна неудача — не насовсем"); await openProgram(app); await until(what, fellBack); };
  // Упало через 2 с после показа — пока Electron ещё смотрит: прежнее окно открывается само. Второй раз — до «Проверить снова».
  const shown = () => readdirSync(tmpdir()).filter((name) => name.startsWith("liver-window-")).some((name) => {
    try { return readFileSync(join(tmpdir(), name, "marks"), "utf8").includes("shown\n"); } catch { return false; } // передача как раз кончилась
  });
  for (const last of [false, true]) {
    await openProgram(app);
    await until("новое окно на экране", shown);
    await pause(2_000);
    process.kill(listShellPids(app)[0], "SIGKILL");
    await until(last ? "упало второй раз — прежнее, и новое больше не пробуется" : "упало сразу после показа — открылось прежнее", last ? fellBack : counted);
    await close();
  }
  await openProgram(app);
  await pause(5_000);
  await until("дальше — сразу прежнее", fellBack);
  await again();
  // Зависло: открытое окно не отвечает — второй запуск закрывает его и открывает Liver заново.
  await openProgram(app);
  await until("новое окно открыто", settled(1, false));
  const [stuck] = listShellPids(app);
  if (win) {
    execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command",
      `Add-Type -Name Nt -Namespace Liver -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(System.IntPtr handle);'; [void][Liver.Nt]::NtSuspendProcess((Get-Process -Id ${stuck}).Handle)`], { windowsHide: true, env: windowsPowerShellEnv() });
  } else process.kill(stuck, "SIGSTOP");
  await openProgram(app);
  await until("зависшее окно закрыто, Liver открыт заново", () => settled(1, false)() && listShellPids(app)[0] !== stuck);
  await again();
  // WebView2 удалили, пока Liver стоял значком: человек открывает окно — новое показать нечем, открывается прежнее.
  if (webviewByInstaller()) {
    await openProgram(app, ["--hidden"]);
    await until("значок новой оболочки", settled(1, false));
    execFileSync(process.execPath, [join(import.meta.dirname, "webview2-part.mjs"), "--remove"], { windowsHide: true, stdio: "inherit" });
    await openProgram(app);
    await until("движка нет — открылось прежнее окно", counted);
    await secondTime("движка нет и во второй раз — новое больше не пробуется");
    await again();
  }
  // Node на месте программы окна: папки shell как программы он не знает и выходит с ошибкой.
  await retryBusy(() => copyFileSync(process.execPath, placedShell()));
  await openProgram(app);
  await until("новое окно не открылось — открылось прежнее", counted);
  await secondTime("не открылось второй раз подряд — новое больше не пробуется");
  await again();
  writeNewWindow(process.env, false);
  // Проверка программы — не окно: закрывать её вместе с Liver нельзя.
  const checking = spawn(placedShell(), ["--check"], { windowsHide: true, stdio: "ignore" });
  const checked = new Promise((done) => { checking.once("exit", done); });
  assert.deepEqual(listShellPids(app), [], "--check принят за окно");
  assert.equal(await checked, 0);
}

// Окно программы, открытое так же, как значком: панель поднимается и рисуется.
const shot = join(process.env.RUNNER_TEMP, `liver-${process.platform}-${process.arch}.png`);
if (process.platform === "linux") {
  // Настоящим запуском из меню. Снимок — с экрана: без оконного менеджера окно само себя
  // не снимает. Программа остаётся открытой: закрыть её должно удаление.
  const window = spawn("/usr/bin/liver", [], { detached: true, stdio: "ignore" });
  let exited = null;
  window.on("exit", (code) => { exited = code; });
  await new Promise((r) => setTimeout(r, 30_000));
  assert.equal(exited, null, "программа закрылась сама");
  window.unref();
  execFileSync("import", ["-window", "root", shot], { windowsHide: true });
} else {
  rmSync(shot, { force: true });
  const opened = spawnSync(electronBinary(join(app, "desktop")), [join(app, "desktop")], { env: { ...process.env, LIVER_CAPTURE: shot }, encoding: "utf8", timeout: 120_000 });
  assert.ok(existsSync(shot), `окно не открылось: ${opened.error ?? ""} ${opened.stderr}`);
}
assert.ok(statSync(shot).size > 15_000, "окно пустое");
assert.ok(existsSync(join(data, "panel")), "панель пишет данные рядом с программой");
const { hasLegacyData } = await load("console-core/paths.mjs");
assert.ok(!existsSync(join(homedir(), "Desktop", "Liver")) && !hasLegacyData(), "данные появились в другом месте");

// Claude Code, плагин и его библиотеки — часть установки на всех системах: на Windows их ставит
// установщик, на macOS и Linux — place.sh из пакета. Панель при запуске — только запасной путь.
const { setupClaude, pluginInstalled, pluginInstallPath } = await load("console-core/claude-setup.mjs");
const { claudeProgram } = await load("console-core/platform/programs.mjs");
const claudeWorks = () => spawnSync(claudeProgram({ home: homedir() }), ["--version"], { windowsHide: true, stdio: "ignore" }).status === 0;
assert.ok(claudeWorks() && pluginInstalled(), "установщик не поставил Claude Code и плагин");
const pluginDir = pluginInstallPath();
assert.ok(pluginDir && existsSync(join(pluginDir, "node_modules")), `установщик не поставил библиотеки плагина: ${pluginDir}`);
for (let i = 0; i < 72 && !(claudeWorks() && pluginInstalled()); i++) await new Promise((r) => setTimeout(r, 5_000));
console.log(`Claude Code и плагин после установки и первого запуска: ${claudeWorks() && pluginInstalled() ? "стоят" : "нет"}`);

// «Подключить»: то, что не встало, ставится, затем вход (здесь — без входа).
const asked = [];
const ready = setupClaude({
  run: (program, args, options = {}) => {
    asked.push(args.join(" "));
    return args[0] === "auth" ? 0 : spawnSync(program, args, { windowsHide: true, stdio: "inherit", cwd: homedir(), ...options }).status ?? 1;
  },
});
assert.ok(ready && pluginInstalled(), "Claude не подготовлен");

// Кнопка «Обновить» в поставленной копии — по-настоящему: откатываем программу на прошлую
// метку и обновляем тем же applyUpdate, что кнопка и автообновление (git, npm и самопроверка
// установки). Потом возвращаем код, с которым она поставлена: дальше — проверка удаления.
// Ветка обновлений (origin/main) — собранная правка, а не нынешний main GitHub: проверяется то,
// что собрано. Прошлая метка со старым кодом (до 1.3053) обновляется на самую новую метку, с
// новым — на ветку обновлений; правильный номер после обновления — тот, что она сама назвала.
const orig = git("rev-parse", "HEAD");
git("update-ref", "refs/remotes/origin/main", orig);
const tags = git("tag", "--list", "v*").split(/\r?\n/).filter(Boolean);
const { compareVersions, currentVersion } = await load("console-core/update.mjs");
tags.sort((a, b) => compareVersions(b, a));
const builtVersion = currentVersion(app);
const older = tags.filter((t) => git("rev-parse", `${t}^{commit}`) !== orig && compareVersions(t, builtVersion) < 0);
const hasCodeVersion = (t) => { try { git("cat-file", "-e", `${t}:console-core/code-version.mjs`); return true; } catch { return false; } };
// Откуда обновляются люди: с прошлой метки и с последней метки старого кода (до счёта правок,
// установщики 1.3002 и раньше): их update.mjs грузит часть новой версии в своём процессе —
// так выпуск 1.3071 на Windows откатывался, хотя с прошлой метки обновлялся.
// Открытая панель через минуту после запуска сама проверяет обновления и вернула бы метки и origin/main к тем, что на
// GitHub, посреди проверки: пока она идёт, спрашивать панели негде.
const origin = git("remote", "get-url", "origin");
git("remote", "set-url", "origin", join(app, "no-such-origin"));
const sources = [...new Set([older[0], older.find((t) => !hasCodeVersion(t))].filter(Boolean))];
try {
  for (const previous of sources) {
    // Прошлая метка со старым кодом видит только метки: сборка без своей метки (package-check, main
    // между выпусками) — метка на собранной правке, только в этой копии и на время проверки.
    let localTag = null;
    const oldCode = !hasCodeVersion(previous);
    if (oldCode && !tags.some((t) => compareVersions(t, previous) > 0 && git("rev-parse", `${t}^{commit}`) === orig)) {
      localTag = `v${builtVersion}`;
      if (!tags.includes(localTag)) { git("tag", localTag, orig); tags.unshift(localTag); tags.sort((x, y) => compareVersions(y, x)); } else localTag = null;
    }
    git("checkout", "-q", "-B", "main", previous);
    try {
      // Обновляет код прошлой версии — как у человека: кнопка поставленной панели зовёт её
      // собственный update.mjs. Поэтому отдельным процессом Node на файлах прошлой метки, а не
      // модулем, загруженным выше из новой версии: тот подтягивал бы свои новые файлы, которых в
      // прошлой метке нет (так выпуск 1.3001 упал на runtime-parts.mjs).
      const updateUrl = pathToFileURL(join(app, "console-core", "update.mjs")).href;
      const script = [
        `const m = await import(${JSON.stringify(updateUrl)});`,
        `const info = await m.checkForUpdate({ root: ${JSON.stringify(app)}, fetch: false });`,
        // Старый код отдаёт метку (tag), новый — правку (target).
        "const target = info.target ?? info.tag;",
        `if (!info.available || !target) { console.error("нет обновления: " + JSON.stringify(info)); process.exit(2); }`,
        `const result = await m.applyUpdate(target, { root: ${JSON.stringify(app)} });`,
        `console.log("applied: " + JSON.stringify({ ...result, latest: info.latest }));`,
      ].join("\n");
      const updated = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        encoding: "utf8", windowsHide: true, env: { ...process.env, AGENT_CONSOLE_HOME: join(data, "panel") },
      });
      process.stdout.write(updated.stdout ?? "");
      process.stderr.write(updated.stderr ?? "");
      assert.equal(updated.status, 0, `обновление кодом ${previous} не прошло`);
      const applied = JSON.parse(/^applied: (.+)$/m.exec(updated.stdout)[1]);
      // Старый код идёт на самую новую метку, новый — на ветку обновлений (собранную правку).
      const expected = oldCode ? [tags[0].slice(1)] : [builtVersion];
      assert.ok(expected.includes(applied.latest), `обновление с ${previous} предложило ${applied.latest}, ждали ${expected.join(", ")}`);
      assert.equal(currentVersion(app), applied.latest, `обновилось не до ${applied.latest}`);
      assert.equal(git("status", "--porcelain", "--untracked-files=no"), "", "обновление оставило изменённые файлы");
      console.log(`update: ${previous} → ${applied.latest}`);
    } finally {
      git("checkout", "-q", "-B", "main", orig);
      if (localTag) { git("tag", "-d", localTag); tags.splice(tags.indexOf(localTag), 1); }
    }
  }
} finally { git("remote", "set-url", "origin", origin); }

// Права администратора — командой, которую зовёт установщик. Задачи меняет программа окна (Liver.exe): её нет и не
// скачать — причина словами и ни одной задачи; связь вернулась — докачана. Задачи остаются: убрать их должно удаление.
if (win) {
  const { elevationFacts } = await load("console-core/elevation.mjs");
  const { panelTranslator } = await load("console-core/i18n.mjs");
  const facts = () => elevationFacts({ appDir: join(app, "desktop") });
  const ask = (args, more = {}) => spawnSync(process.execPath, [join(app, "install", "elevation.mjs"), ...args], { windowsHide: true, encoding: "utf8", env: { ...process.env, ...more } });
  rmSync(join(app, "runtime", "shell"), { recursive: true });
  const offline = ask(["on"], { HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "" });
  assert.equal(offline.status, 1, offline.stdout);
  assert.ok(offline.stderr.includes(panelTranslator()("server.elevation.program_download")), offline.stderr);
  assert.equal(facts().task, null, "программы нет, а задача есть");
  const turnOn = () => {
    for (const args of [["on"], ["autostart", "on"]]) { const done = ask(args); assert.equal(done.status, 0, done.stderr); }
    const { task, logon } = facts();
    assert.ok(task?.highest && logon && !logon.highest, JSON.stringify({ task, logon }));
  };
  turnOn();
  // Удаление без программы окна и без сети: задачу с правами убирает сама Windows.
  rmSync(join(app, "runtime", "shell"), { recursive: true });
  const removed = ask(["remove"], { HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "" });
  assert.equal(removed.status, 0, removed.stderr);
  assert.deepEqual([facts().task, facts().logon], [null, null], "задачи остались без программы");
  assert.ok(!existsSync(join(app, "runtime", "shell")), "ради удаления программа не скачивается");
  turnOn();
  console.log("ok: права администратора включены, задачи на месте");
}
console.log(`ok: ${base}`);
process.exit(0);
