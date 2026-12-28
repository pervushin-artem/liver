// Лицензии панели и программ в установке (console-core/notices.mjs): что находится, что пропускается.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { NOTICE_FILES, readNotices } from "../console-core/notices.mjs";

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
    // Нечитаемый файл не роняет список.
    assert.deepEqual(readNotices({ root, read: (p) => { if (p.includes("node")) throw new Error("EACCES"); return "x"; } }).map((n) => n.name), ["Liver", "ffmpeg", "Git"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
  assert.ok(NOTICE_FILES.every((n) => n.files.length));
});

test("лицензии: кнопка в Настройках, маршрут сервера и подписи ru/en", () => {
  const app = readFileSync(new URL("../web-panel/public/app.js", import.meta.url), "utf8");
  const server = readFileSync(new URL("../web-panel/server.mjs", import.meta.url), "utf8");
  assert.match(app, /"data-act": "notices", onclick: \(\) => openNotices\(\)/);
  assert.match(app, /api\("GET", "\/api\/notices"\)/);
  assert.ok(server.includes("[\"GET\", /^\\/api\\/notices$/, () => ({ notices: readNotices() })]"), "маршрут — шаблоном, как остальные");
  for (const lang of ["ru", "en"]) {
    const dict = JSON.parse(readFileSync(new URL(`../locales/${lang}/update.json`, import.meta.url), "utf8"));
    for (const key of ["settings.notices_show", "settings.notices_card_text", "settings.notices_title", "settings.notices_text", "settings.notices_close"]) assert.ok(dict[key], `${lang} ${key}`);
  }
});
