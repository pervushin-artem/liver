// Имя панели задач в настоящем ярлыке Windows (desktop/shortcuts.mjs): записывает Electron, как при запуске Liver, а
// читает сама Windows. Только на машине CI, где Electron поставлен; окон не открывает.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { electronBinary } from "../console-core/platform/desktop.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const DESKTOP = fileURLToPath(new URL("../desktop", import.meta.url));
const ELECTRON = electronBinary(DESKTOP);
const skip = process.platform !== "win32" ? "ярлыки — только Windows"
  : !existsSync(ELECTRON) ? "Electron не поставлен (npm ci в desktop/)"
  : process.env.GITHUB_ACTIONS !== "true" && "запускает Electron — только на машине CI";

test("ярлык Liver получает имя окна, остальное в нём прежнее; чужой ярлык не меняется", { skip }, () => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "liver ярлык ")));
  try {
    const answer = join(home, "answer.json");
    const app = join(home, "app");
    mkdirSync(app);
    writeFileSync(join(app, "package.json"), JSON.stringify({ name: "shortcut-test", main: "main.mjs", type: "module" }));
    writeFileSync(join(app, "main.mjs"), `import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { app, shell } from "electron";
import { joinShortcuts } from ${JSON.stringify(new URL("../desktop/shortcuts.mjs", import.meta.url).href)};
const home = ${JSON.stringify(home)}, appDir = ${JSON.stringify(DESKTOP)};
const own = { target: process.execPath, args: '"' + appDir + '"', cwd: appDir, description: "Liver", icon: join(appDir, "icon.ico"), iconIndex: 0 };
app.disableHardwareAcceleration();
app.whenReady().then(() => {
  const log = [];
  const made = [["Liver.lnk", own], ["Other.lnk", { ...own, args: '"C:\\\\other"' }]].map(([name, fields]) => shell.writeShortcutLink(join(home, name), "create", fields));
  const run = () => joinShortcuts({ shell, app: { getPath: (name) => (name === "desktop" ? home : join(home, "none")) }, taskbar: { id: "Liver.Panel.test" }, appDir, program: process.execPath, log: (line) => log.push(line) });
  const joined = [run(), run()];
  writeFileSync(${JSON.stringify(answer)}, JSON.stringify({ made, joined, log, link: shell.readShortcutLink(join(home, "Liver.lnk")), own }));
  app.exit(0);
}).catch((error) => { console.error(error); app.exit(1); });
`);
    execFileSync(ELECTRON, [app], { windowsHide: true, timeout: 60_000, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, APPDATA: join(home, "roaming") } });
    const { made, joined, log, link, own } = JSON.parse(readFileSync(answer, "utf8"));
    assert.deepEqual(made, [true, true]);
    assert.deepEqual(log, []);
    assert.deepEqual(joined, [[join(home, "Liver.lnk")], []], "второй раз менять нечего");
    for (const field of ["target", "args", "cwd", "description", "icon"]) assert.equal(link[field], own[field], field);
    const read = execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command",
      "$d = (New-Object -ComObject Shell.Application).NameSpace($env:LIVER_DIR); foreach ($n in 'Liver.lnk', 'Other.lnk') { '[' + $d.ParseName($n).ExtendedProperty('System.AppUserModel.ID') + ']' }"],
    { encoding: "utf8", windowsHide: true, env: { ...windowsPowerShellEnv(), LIVER_DIR: home } });
    const [mine, other] = read.trim().split(/\r?\n/);
    assert.equal(mine, "[Liver.Panel.test]");
    assert.notEqual(other, mine);
  } finally { removeTestDir(home); }
});
