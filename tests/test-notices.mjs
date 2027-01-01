// Лицензии панели и программ в установке (console-core/notices.mjs): что находится, что пропускается.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { NOTICE_FILES, readNotices } from "../console-core/notices.mjs";
import { packageParts } from "../console-core/runtime-parts.mjs";

test("лицензии: установка из репозитория — только своя, установщик — и программы в runtime", () => {
  const own = readNotices();
  assert.equal(own[0].name, "Liver");
  assert.match(own[0].text, /License/i);
  const root = mkdtempSync(join(tmpdir(), "notices-"));
  try {
    writeFileSync(join(root, "LICENSE"), "MIT");
    mkdirSync(join(root, "runtime", "node"), { recursive: true });
    mkdirSync(join(root, "runtime", "git"), { recursive: true });
    writeFileSync(join(root, "runtime", "NOTICE-ffmpeg.txt"), "LGPL");
    writeFileSync(join(root, "runtime", "node", "LICENSE"), "Node");
    writeFileSync(join(root, "runtime", "git", "LICENSE.txt"), "GPL-2");
    assert.deepEqual(readNotices({ root }).map((n) => n.name), ["Liver", "ffmpeg", "Node.js", "Git"]);
    const shell = join(root, "runtime", "shell", packageParts().shell.version);
    mkdirSync(shell, { recursive: true });
    writeFileSync(join(shell, "NOTICE-shell.txt"), "MPL");
    assert.deepEqual(readNotices({ root, voice: () => [] }).at(-1), { name: "Liver window", text: "MPL" });
    // Условия Microsoft WebView2 — только там, где его ставит Liver; лицензия Liver на него не распространяется.
    const webview = (platform) => readNotices({ platform, voice: () => [] }).find((n) => n.name === "Microsoft WebView2")?.text;
    assert.match(webview("win32"), /AGPL 3\.0\) does not apply[\s\S]+SmartScreen[\s\S]+MICROSOFT SOFTWARE LICENSE TERMS/);
    assert.deepEqual([webview("darwin"), webview("linux")], [undefined, undefined]);
    // Нечитаемый файл не роняет список.
    assert.deepEqual(readNotices({ root, read: (p) => { if (p.includes("node")) throw new Error("EACCES"); return "x"; } }).map((n) => n.name), ["Liver", "ffmpeg", "Git", "Liver window"]);
  } finally { removeTestDir(root); }
  assert.ok(NOTICE_FILES.every((n) => n.files.length));
});

test("лицензии: распознавание голоса — whisper.cpp и соглашение NVIDIA из папки сборок, если они стоят", () => {
  const root = mkdtempSync(join(tmpdir(), "notices-voice-"));
  try {
    writeFileSync(join(root, "LICENSE"), "MIT");
    writeFileSync(join(root, "whisper.txt"), "MIT whisper");
    writeFileSync(join(root, "cuda.txt"), "NVIDIA EULA");
    const voice = () => [{ name: "whisper.cpp", files: [join(root, "whisper.txt")] }, { name: "NVIDIA CUDA", files: [join(root, "cuda.txt")] }, { name: "нет файла", files: [join(root, "none.txt")] }];
    assert.deepEqual(readNotices({ root, voice }).map((n) => [n.name, n.text]), [["Liver", "MIT"], ["whisper.cpp", "MIT whisper"], ["NVIDIA CUDA", "NVIDIA EULA"]]);
  } finally { removeTestDir(root); }
});

test("лицензии: кнопка в Настройках, маршрут сервера и подписи ru/en", () => {
  const app = ["app-settings.js", "app-lifecycle.js"].map((name) => readFileSync(new URL(`../web-panel/public/${name}`, import.meta.url), "utf8")).join("\n");
  const server = readFileSync(new URL("../web-panel/server-agent-views.mjs", import.meta.url), "utf8");
  assert.match(app, /"data-act": "notices", onclick: \(\) => openNotices\(\)/);
  assert.match(app, /api\("GET", "\/api\/notices"\)/);
  assert.ok(server.includes("[\"GET\", /^\\/api\\/notices$/, () => ({ notices: readNotices() })]"), "маршрут — шаблоном, как остальные");
  for (const lang of ["ru", "en"]) {
    const dict = JSON.parse(readFileSync(new URL(`../locales/${lang}/update.json`, import.meta.url), "utf8"));
    for (const key of ["settings.notices_show", "settings.notices_card_text", "settings.notices_title", "settings.notices_text", "settings.notices_close"]) assert.ok(dict[key], `${lang} ${key}`);
  }
});
