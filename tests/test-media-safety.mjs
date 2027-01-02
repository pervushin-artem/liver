// Чужое содержимое в программах владельца (находка независимой проверки, 01.12.2026):
// HTML → PDF не обращается никуда, кроме своей страницы, а «ролик», который на деле
// список воспроизведения, не открывает другие файлы. Настоящие браузер и ffmpeg, только
// временные файлы и свой сервер на 127.0.0.1.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

import { makeFrameSheet } from "../console-core/motion-frames.mjs";
import { PDF_CSP, electronPrinter, findBrowser, findPdfPrinter, printFailure, renderPdf, renderPdfInto } from "../claude-router/pdf-render.mjs";
import { thumbArgs, videoMeta } from "../claude-router/video-meta.mjs";
import { SAFE_INPUT_ARGS } from "../console-core/media-input.mjs";
import { VIDEO_MARK, applyCaptionPatch, applyVideoPatch } from "../console-core/plugin-patch-media.mjs";
import { applyReplyPatch } from "../console-core/plugin-patch-reply.mjs";
import { routerSource } from "./helpers/router-source.mjs";

/** Печать, сбой которой в отчёте теста виден целиком: message — для агента, причина — в details. */
const print = (...args) => renderPdf(...args).catch((error) => { throw new Error([error.message, error.details].filter(Boolean).join("\n"), { cause: error }); });

async function withDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "media-safety-"));
  try { await run(dir); } finally { removeTestDir(dir); }
}

// Печатают браузер и, если его нет, Electron программы Liver: граница одна для обоих.
const printers = { "браузер": findBrowser() && { kind: "browser", exe: findBrowser() }, "Electron Liver": electronPrinter() && { kind: "electron", exe: electronPrinter() } };
for (const [printerName, printer] of Object.entries(printers))
test(`PDF (${printerName}): ни переход, ни вставка не обращаются к чужому адресу — и с CSP, и одним прокси`, { skip: printer ? false : "нет программы", timeout: 600_000 }, () => withDir(async (dir) => {
  const hits = [];
  const canary = createServer((req, res) => { hits.push(req.url); res.writeHead(200, { "Content-Type": "text/html", Connection: "close" }); res.end("<h1>CANARY</h1>"); });
  await new Promise((done) => canary.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${canary.address().port}`;
  try {
    await (await fetch(`${base}/control`)).text();
    assert.deepEqual(hits.splice(0), ["/control"], "негатив-контроль: сервер отвечает и запросы считает");
    const page = `<!doctype html><meta charset="utf-8"><h1>Отчёт</h1>`;
    const attacks = {
      "переход": `<meta http-equiv="refresh" content="0;url=${base}/refresh">`,
      "переход на localhost": `<meta http-equiv="refresh" content="0;url=${base.replace("127.0.0.1", "localhost")}/local">`,
      "вставки": `<iframe src="${base}/iframe"></iframe><img src="${base}/img"><link rel="stylesheet" href="${base}/css"><link rel="prefetch" href="${base}/prefetch">`,
      "сценарий": `<script>location = "${base}/script"; fetch("${base}/fetch")</script>`,
    };
    for (const [name, html] of Object.entries(attacks)) {
      // Без CSP печать может и не получиться: важно только, что запросов наружу нет.
      for (const csp of [PDF_CSP, ""]) {
        await renderPdf(page + html, join(dir, "attack.pdf"), { csp, printer }).catch(() => {});
        assert.deepEqual(hits, [], `${name}, CSP ${csp ? "есть" : "нет"}`);
      }
    }
    const out = join(dir, "good.pdf");
    await print(`${page}<style>h1{color:red}</style><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">`, out, { printer });
    assert.equal(readFileSync(out).subarray(0, 5).toString(), "%PDF-");
    assert.ok(statSync(out).size > 500);
    // Переход заблокирован самой страницей: отчёт печатается, а не страница ошибки прокси.
    await print(page + attacks["переход"], out, { printer });
    assert.ok(existsSync(out));
  } finally {
    canary.closeAllConnections();
    await new Promise((done) => canary.close(done));
  }
}));

test("PDF: без браузера печатает Electron программы Liver; нет и его — понятная ошибка", async () => {
  assert.deepEqual(findPdfPrinter({ electron: () => "/L/electron" }).kind, findBrowser() ? "browser" : "electron");
  assert.equal(findPdfPrinter({ browser: "/нет/такого", electron: () => "/L/electron" }), null, "явный браузер не подменяется");
  assert.equal(electronPrinter({ desktop: "/d", platform: "darwin", exists: (p) => p.replaceAll("\\", "/").endsWith("Electron.app/Contents/MacOS/Electron") }), "/d/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron".replaceAll("/", sep));
  await assert.rejects(renderPdf("<p>x</p>", "x.pdf", { printer: null }), /Edge, Chrome или Chromium/);
});

test("PDF не напечатан: агенту — код выхода, сигнал или срок и дошёл ли до страницы; пути компьютера — только журналу", () => {
  const command = "Command failed: C:\\Edge\\msedge.exe --user-data-dir=C:\\Users\\Имя Фамилия\\Temp";
  const failure = (error, stderr = "", served = false) => printFailure(Object.assign(new Error(command), error), stderr, { served });
  assert.equal(failure({ code: 21 }, "строка\r\n", true).message, "браузер не напечатал PDF: вышел с кодом 21; страницу отчёта открыл");
  assert.match(failure({ code: 3221225477 }).message, /вышел с кодом 3221225477 \(0xc0000005\); страницу отчёта не открыл$/);
  assert.match(failure({ code: null, killed: true, signal: "SIGTERM" }).message, /не уложился в 60 с и снят/);
  assert.match(failure({ code: null, signal: "SIGSEGV" }).message, /завершён сигналом SIGSEGV/);
  assert.match(failure({ code: "ENOENT" }).message, /не запустился: ENOENT/);
  // Так о переполнении вывода говорит execFile: и код строкой, и killed.
  assert.match(failure({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true }).message, /PDF: вывел слишком много текста и снят;/);
  const said = "ERROR: Failed to open C:\\Users\\Имя Фамилия\\AppData\\Local\\Temp\\x, file:///home/person/y";
  for (const error of [{ code: 1 }, {}]) {
    const { message, details } = failure(error, said);
    assert.doesNotMatch(message, /[\\]|Users|home|Фамилия|person/, "путей у агента нет");
    assert.ok(details.includes(command) && details.includes(said), "журналу — всё");
  }
});

test("PDF: браузер не запросил страницу — ошибка, а не чужой PDF", () => withDir(async (dir) => {
  // Вместо браузера node: он завершится, страницу не запросив.
  await assert.rejects(renderPdf("<p>x</p>", join(dir, "o.pdf"), { browser: process.execPath }), /браузер/);
  assert.equal(existsSync(join(dir, "o.pdf")), false);
}));

test("PDF в outbox: браузер печатает в свою папку, подложенная ссылка на месте PDF не ведёт запись в чужой файл", () => withDir(async (dir) => {
  const outbox = join(dir, "outbox");
  mkdirSync(outbox);
  const victim = join(dir, "victim.txt");
  let printedTo = null;
  const render = async (html, out) => { printedTo = out; writeFileSync(out, `%PDF-${html}`); return out; };
  let planted = true;
  try { symlinkSync(victim, join(outbox, "otvet.pdf"), "file"); } catch { planted = false; /* Windows без права на ссылки */ }
  const out = await renderPdfInto("x", outbox, "otvet", { render });
  assert.equal(out, join(outbox, "otvet.pdf"));
  assert.ok(!printedTo.startsWith(outbox), `браузер печатает не в outbox: ${printedTo}`);
  assert.equal(existsSync(printedTo), false, "временная папка печати убрана");
  assert.equal(readFileSync(out, "utf8"), "%PDF-x");
  assert.equal(lstatSync(out).isSymbolicLink(), false, "в outbox — свой файл, не ссылка");
  if (planted) assert.equal(existsSync(victim), false, "файл по ссылке не создан");
  // Тот же PDF ещё раз — заменяется, а не «уже есть».
  assert.equal(await renderPdfInto("y", outbox, "otvet", { render }), out);
  assert.equal(readFileSync(out, "utf8"), "%PDF-y");
  // Печать не удалась — в outbox ничего, временной папки нет.
  await assert.rejects(renderPdfInto("z", outbox, "net", { render: async (_h, o) => { printedTo = o; throw new Error("сбой"); } }), /сбой/);
  assert.equal(existsSync(join(outbox, "net.pdf")), false);
  assert.equal(existsSync(join(printedTo, "..")), false);
  // Временную папку ещё держит браузер (Windows, EBUSY): PDF уже в outbox — это успех, а
  // уборка — с повторами, как у профиля браузера.
  let removed = null;
  const busy = (path, opts) => { removed = { path, opts }; throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }); };
  assert.equal(await renderPdfInto("w", outbox, "zanyato", { render, removeTemp: busy }), join(outbox, "zanyato.pdf"));
  assert.equal(readFileSync(join(outbox, "zanyato.pdf"), "utf8"), "%PDF-w");
  assert.equal(removed.path, join(printedTo, ".."));
  assert.ok(removed.opts.maxRetries > 0 && removed.opts.recursive, "с повторами");
  removeTestDir(removed.path);
  assert.match(routerSource, /renderPdfInto\(snap\.bytes, store\.paths\(key\)\.outbox, pdfTitle\(args\.name, snap\.fileName\),/, "make_pdf роутера печатает через renderPdfInto");
}));

test("защита ffmpeg стоит перед входным файлом во всех местах, и у плагина тоже", () => {
  const guard = SAFE_INPUT_ARGS.join(" ");
  const thumb = thumbArgs("in.mp4", "out.jpg", 1).join(" ");
  assert.ok(thumb.includes(`${guard} -i in.mp4`), thumb);
  for (const file of ["console-core/motion-frames.mjs", "claude-router/video-meta.mjs"]) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    // Каждый вход (-i у ffmpeg, последний аргумент у ffprobe) — только вместе с защитой.
    assert.equal(text.match(/\.\.\.SAFE_INPUT_ARGS/g)?.length, 2, file);
  }
});

let ffmpeg = true;
try { for (const program of ["ffmpeg", "ffprobe"]) execFileSync(program, ["-version"], { windowsHide: true, stdio: "ignore" }); } catch { ffmpeg = false; }

test("ffmpeg: список воспроизведения под видом ролика не открывает другой файл; настоящие ролики работают", { skip: ffmpeg ? false : "нет ffmpeg", timeout: 120_000 }, () => withDir(async (dir) => {
  const make = (name, ...args) => {
    const file = join(dir, name);
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=64x64:rate=10:duration=2", ...args, file], { windowsHide: true });
    return file;
  };
  const secret = make("secret.mp4", "-pix_fmt", "yuv420p");
  make("secret.ts", "-pix_fmt", "yuv420p", "-f", "mpegts");
  const sheet = join(dir, "sheet.png");
  const fakes = {
    ffconcat: "ffconcat version 1.0\nfile 'secret.mp4'\n",
    hls: "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsecret.ts\n#EXT-X-ENDLIST\n",
  };
  const opens = (input, guard) => {
    try { return execFileSync("ffprobe", ["-v", "error", ...guard, "-show_entries", "format=format_name", "-of", "default=nw=1:nk=1", input], { windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; }
  };
  for (const [name, text] of Object.entries(fakes)) {
    const input = join(dir, "clip.mp4");
    writeFileSync(input, text);
    rmSync(sheet, { force: true });
    if (name === "ffconcat") assert.equal(opens(input, []), "concat", "негатив-контроль: без защиты список открывается");
    assert.equal(opens(input, SAFE_INPUT_ARGS), "", name);
    assert.equal(await makeFrameSheet(input, sheet), false, name);
    assert.equal(existsSync(sheet), false, name);
    assert.deepEqual(await videoMeta(Buffer.from(text)), { meta: {}, thumb: null }, name);
  }
  // Виды, которые присылает Telegram: видео, GIF и видео-стикер.
  const clips = [secret, make("a.mov", "-pix_fmt", "yuv420p"), make("a.gif"), make("a.webm", "-c:v", "libvpx-vp9")];
  for (const clip of clips) {
    rmSync(sheet, { force: true });
    assert.equal(await makeFrameSheet(clip, sheet), true, clip);
  }
  const { meta, thumb } = await videoMeta(readFileSync(secret));
  assert.deepEqual([meta.width, meta.height, Boolean(thumb)], [64, 64, true]);
}));

test("плагин: правка видео ставит защиту, сбой замера пишет в журнал, квадрат 0:00 переотправляет и обновляет прежние v3 и v4", () => {
  const guard = SAFE_INPUT_ARGS.map((arg) => `'${arg}', `).join("");
  const probeLine = "                  const data = JSON.parse(probe.stdout || '{}')";
  const v4 = [
    "// agent-console: video v4",
    "              const media = await (async () => {",
    `spawnSync('ffprobe', ['-v', 'error', ${guard}'-select_streams', 'v:0'])`,
    probeLine,
    `spawnSync('ffmpeg', ['-v', 'error', '-y', '-ss', at, ${guard}'-i', f, '-frames:v'])`,
    "                return out",
    "              })()",
    "              const v = await bot.api.sendVideo(chat_id, input, { ...(opts ?? {}), ...cap, ...media.meta, ...(media.thumb ? { thumbnail: new InputFile(media.thumb) } : {}), supports_streaming: true })",
    "              if (media.thumb) { try { (await import('node:fs')).unlinkSync(media.thumb) } catch {} }",
  ].join("\n");
  const v3 = v4.replace("video v4", "video v3").replaceAll(guard, "");
  const v5 = applyVideoPatch(v4).text;
  assert.ok(v5.includes(`// ${VIDEO_MARK}`) && VIDEO_MARK.endsWith("v6"));
  assert.ok(!v5.includes("video v5") && !v5.includes("const media = await"), "прежняя версия заменена целиком");
  assert.match(v5, /const measure = async \(\) => \{/);
  assert.match(v5, /if \(!media\.meta\.width\) \{/, "замер без размеров повторяется");
  assert.match(v5, /if \(broken\(v\)\) \{[\s\S]*bot\.api\.deleteMessage\(chat_id, v\.message_id\)[\s\S]*v = await sendOnce\(\)/, "квадрат 0:00 удаляется и уходит заново");
  assert.equal((v5.match(/bot\.api\.sendVideo\(/g) ?? []).length, 1, "одна точка отправки");
  assert.match(v5, /if \(probe\.error \|\| probe\.status !== 0\) process\.stderr\.write\('telegram channel: ffprobe failed: '/, "сбой замера — в журнал, а не молча");
  assert.ok(v5.indexOf("ffprobe failed") < v5.indexOf(probeLine));
  assert.deepEqual(applyVideoPatch(v4), { text: v5, state: "updated" });
  assert.deepEqual(applyVideoPatch(v3), { text: v5, state: "updated" });
  assert.deepEqual(applyVideoPatch(v3.replaceAll("\n", "\r\n")), { text: v5.replaceAll("\n", "\r\n"), state: "updated" });
  assert.deepEqual(applyVideoPatch(v5), { text: v5, state: "already" });
  const broken = v3.replace("'-i', f", "'-i', other");
  assert.deepEqual(applyVideoPatch(broken), { text: broken, state: "no-anchor" });
});

test("плагин: чистый server.ts получает сразу последнюю версию с защитой у обоих запусков", { skip: process.env.PLUGIN_SERVER_TS ? false : "нет чистого server.ts (PLUGIN_SERVER_TS)" }, () => {
  const clean = readFileSync(process.env.PLUGIN_SERVER_TS, "utf8");
  const { text, state } = applyVideoPatch(applyCaptionPatch(applyReplyPatch(clean).text).text);
  assert.equal(state, "patched");
  assert.equal(text.split("'-format_whitelist'").length, 3);
});
