// Папка Liver при установке на Windows: настоящая программа окна (shell/src/platform/folder.rs) создаёт её закрытой от
// других — правами этого процесса и по плану, который получает копия с правами администратора. Только на машине CI.
// Окна UAC здесь нет: машина CI и так с правами администратора.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { shellBinary } from "../console-core/platform/desktop.mjs";
import { encodePlan, readToken } from "../console-core/platform/elevation.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const LIVER = process.env.LIVER_TEST_SHELL || shellBinary(fileURLToPath(new URL("../shell", import.meta.url)));
const skip = process.platform !== "win32" ? "папка с правами Windows — только Windows"
  : !existsSync(LIVER) ? "оболочка не собрана (cargo build --release --locked в shell/)"
  : process.env.GITHUB_ACTIONS !== "true" && "запускает программу окна — только на машине CI";
const home = skip ? null : realpathSync.native(mkdtempSync(join(tmpdir(), "liver папка ")));
after(() => { if (home) removeTestDir(home); });

const liver = (...args) => {
  const answer = spawnSync(LIVER, args, { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  if (answer.stderr) console.log(answer.stderr.trim());
  return answer.status;
};
/** [наследует ли права папки выше, сколько записей, полный ли доступ у sid] — глазами Windows. */
const rights = (dir, sid) => execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command",
  "$a = [IO.Directory]::GetAccessControl($env:LIVER_DIR); $r = $a.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]); -not $a.AreAccessRulesProtected; $r.Count; [bool]($r | Where-Object { $_.IdentityReference.Value -eq $env:LIVER_SID -and $_.FileSystemRights -eq 'FullControl' -and $_.InheritanceFlags -eq 'ContainerInherit, ObjectInherit' })"],
{ encoding: "utf8", windowsHide: true, env: { ...windowsPowerShellEnv(), LIVER_DIR: dir, LIVER_SID: sid } }).trim().split(/\r?\n/);

test("папка создаётся вместе с недостающими выше и открыта только человеку, системе и администраторам; готовая не меняется", { skip }, () => {
  const { sid } = readToken();
  const made = join(home, "It's Мой", "Liver");
  assert.equal(liver("--make-folder", made), 0);
  assert.deepEqual(rights(made, sid), ["False", "3", "True"]);
  const ready = join(home, "ready");
  mkdirSync(ready);
  const before = rights(ready, sid);
  assert.equal(liver("--make-folder", ready), 0);
  assert.deepEqual(rights(ready, sid), before);
  // Копия с правами администратора получает план — и папку другого человека.
  const other = "S-1-5-21-1-2-3-1001";
  const planned = join(home, "planned");
  assert.equal(liver("--folder", encodePlan({ path: planned, sid: other })), 0);
  assert.deepEqual(rights(planned, other), ["False", "3", "True"]);
  assert.notEqual(liver("--folder", encodePlan({ path: planned, sid: other })), 0, "права готовой папки не меняются и по плану");
});

test("с правами администратора — только новая папка Liver: ни папки Windows, даже через ссылку, ни чужих имён и прав", { skip }, () => {
  const { sid } = readToken();
  const windows = process.env.SystemRoot;
  const link = join(home, "link");
  symlinkSync(join(windows, "System32"), link, "junction");
  for (const path of [join(windows, "liver-test"), join(link, "liver-test"), join(link, "liver-test", "Liver"), join(home, "a.exe.local"), `${home}\\x\\..\\Liver`, "Liver"]) {
    assert.equal(liver("--folder", encodePlan({ path, sid })), 2, path);
    assert.equal(liver("--make-folder", path), 2, path);
    assert.ok(!existsSync(path), path);
  }
  for (const plan of [{ path: join(home, "all"), sid: "S-1-1-0" }, { path: join(home, "all"), sid, run: "cmd" }, { path: join(home, "all") }]) {
    assert.equal(liver("--folder", encodePlan(plan)), 2, JSON.stringify(plan));
  }
  assert.ok(!existsSync(join(home, "all")));
});
