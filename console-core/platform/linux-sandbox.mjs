// Песочница страниц окна Liver на Linux. Ubuntu 23.10+ даёт пространства имён только программам с профилем AppArmor, а
// на них держатся обе песочницы: Electron и WebKitGTK (та — через bubblewrap). Профиль ставит пакет .deb
// (install/package/linux/apparmor); копии из репозитория нужны права администратора — ей даём готовые команды.

import { readFileSync } from "node:fs";
import { posix } from "node:path";

import { electronBinary } from "./desktop.mjs";
import { shellProgramIn } from "./window-shell.mjs";

const PROFILE = "/etc/apparmor.d/liver";
const RESTRICTED = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";

/** Путь в профиле: свои знаки шаблона AppArmor в нём — просто знаки. */
const plain = (path) => path.replace(/[\\"*?[\]{}^]/g, "\\$&");
const quoted = (path) => (/[\s"]/.test(path) ? `"${path}"` : path);

/** Профиль AppArmor обоих окон копии Liver в папке app. Программа окна лежит в папке своего номера. */
export function apparmorProfile(app) {
  const profile = (name, path) => `profile ${name} ${quoted(path)} flags=(unconfined) {\n  userns,\n  include if exists <local/liver>\n}\n`;
  return `abi <abi/4.0>,\ninclude <tunables/global>\n\n${profile("liver", electronBinary(posix.join(plain(app), "desktop"), "linux"))}\n`
    + profile("liver-window", shellProgramIn(posix.join(plain(app), "runtime", "shell", "*"), "linux"));
}

/** Команды, которые дают окнам песочницу, или null: запрета нет или этот профиль уже стоит. */
export function sandboxFix(app, { read = (path) => readFileSync(path, "utf8") } = {}) {
  const text = (path) => { try { return read(path); } catch { return ""; } };
  if (text(RESTRICTED).trim() !== "1") return null;
  const profile = apparmorProfile(app);
  const placed = text(PROFILE);
  if (profile.split("\n").filter((line) => line.startsWith("profile ")).every((line) => placed.includes(line))) return null;
  return [`sudo tee ${PROFILE} >/dev/null <<'LIVER'`, ...profile.trimEnd().split("\n"), "LIVER", `sudo apparmor_parser -r ${PROFILE}`];
}
