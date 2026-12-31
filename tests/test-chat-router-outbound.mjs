// Роутер чатов сквозным прогоном (стенд — tests/helpers/chat-router.mjs): что уходит в чат —
// файлы и запреты на них, видео, кружок, альбом, PDF, опрос, переписка глазами человека.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { DO, OWNER, STRANGER, dm, setup, waitFor } from "./helpers/chat-router.mjs";
import { routerSource } from "./helpers/router-source.mjs";

test("файлы: из своего чата и проекта — можно; из каталога другого чата (в том числе через junction) — отказ", async () => {
  const t = await setup();
  try {
    t.api.push(dm(STRANGER, "первое"));
    await waitFor(() => t.turns().some((e) => e.ev === "turn"), 15_000, "ход");
    const ownerInbox = join(t.stateDir, "chats", `dm-${OWNER}`, "inbox");
    mkdirSync(ownerInbox, { recursive: true });
    writeFileSync(join(ownerInbox, "secret.txt"), "OWNER-SECRET");
    const junction = join(t.workDir, "link");
    symlinkSync(ownerInbox, junction, "junction"); // вне Windows — обычная ссылка
    t.api.push(dm(STRANGER, [
      DO({ call: "reply", args: { text: "файл проекта", files: [join(t.workDir, "readme.txt")] } }),
      DO({ call: "reply", args: { text: "чужой напрямую", files: [join(ownerInbox, "secret.txt")] } }),
      DO({ call: "reply", args: { text: "чужой через junction", files: [join(junction, "secret.txt")] } }),
    ].join("\n")));
    const turn = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.results?.length === 3), 15_000, "ход с файлами");
    assert.equal(turn.results[0].isError, false, turn.results[0].text);
    assert.equal(turn.results[1].isError, true, "файл чужого чата напрямую");
    assert.equal(turn.results[2].isError, true, "файл чужого чата через junction");
    assert.ok(!t.api.sent("sendDocument").some((b) => b.fileName === "secret.txt"));
    // Короткий текст при файле — подпись к нему, одним сообщением (06.11.2026).
    assert.ok(t.api.sent("sendDocument").some((b) => b.fileName === "readme.txt" && b.caption === "файл проекта"), "текст — подпись файла");
    assert.ok(!t.api.sent("sendMessage").some((b) => b.text === "файл проекта"), "и не уходит отдельным сообщением");
    // Профиль full (личка владельца) может слать файлы откуда угодно — кроме каталогов
    // других чатов и служебных: этот запрет держит уже роутер, а не корни ограниченного профиля.
    const strangerInbox = join(t.stateDir, "chats", `dm-${STRANGER}`, "inbox");
    writeFileSync(join(strangerInbox, "their.txt"), "STRANGER-SECRET");
    t.api.push(dm(OWNER, [
      DO({ call: "reply", args: { text: "чужой чат", files: [join(strangerInbox, "their.txt")] } }),
      DO({ call: "reply", args: { text: "токен", files: [join(t.stateDir, ".env")] } }),
      DO({ call: "reply", args: { text: "проект", files: [join(t.workDir, "readme.txt")] } }),
    ].join("\n")));
    const own = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.results?.length === 3 && e.text.includes("their.txt")), 15_000, "ход владельца");
    assert.deepEqual(own.results.map((r) => r.isError), [true, true, false], JSON.stringify(own.results));
    // Настоящий путь — в процессе роутера, без запуска Node на каждый файл (держал цикл всех чатов).
    const router = routerSource;
    assert.doesNotMatch(router, /execFileSync\(process\.execPath/);
    const shared = readFileSync(new URL("../console-core/agent-outbound-file.mjs", import.meta.url), "utf8");
    assert.match(router, /snapshotAgentFile\(file, /, "правило — общее (ядро)");
    assert.doesNotMatch(shared, /execFileSync|spawnSync/);
    assert.match(shared, /const realOf = async \(path\) => \{ try \{ return resolve\(await realpath\(path\)\); \}/);
  } finally { await t.close(); }
});

function hasFfmpegForNotes() {
  try { for (const p of ["ffmpeg", "ffprobe"]) execFileSync(p, ["-version"], { stdio: "ignore", windowsHide: true }); return true; } catch { return false; }
}

// Ролик по выбору агента (09.11.2026): по умолчанию документ, video — плеер, both — оба.
test("reply: видео — документом по умолчанию, плеером по video, обоими по both", async () => {
  const t = await setup();
  try {
    for (const n of ["a", "b", "c"]) writeFileSync(join(t.workDir, `${n}.mp4`), "fake mp4");
    t.api.push(dm(STRANGER, [
      DO({ call: "reply", args: { text: "файлом", files: [join(t.workDir, "a.mp4")] } }),
      DO({ call: "reply", args: { text: "плеером", files: [join(t.workDir, "b.mp4")], video: "video" } }),
      DO({ call: "reply", args: { text: "оба", files: [join(t.workDir, "c.mp4")], video: "both" } }),
    ].join("\n")));
    const turn = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.results?.length === 3), 60_000, "ход с видео"); // замер не-ролика повторяется: ffprobe и ffmpeg до восьми раз
    assert.deepEqual(turn.results.map((r) => r.isError), [false, false, false], JSON.stringify(turn.results));
    const docs = t.api.sent("sendDocument").map((b) => b.fileName).filter((n) => n.endsWith(".mp4")).sort();
    const videos = t.api.sent("sendVideo").map((b) => b.fileName).sort();
    assert.deepEqual(docs, ["a.mp4", "c.mp4"], "документом: по умолчанию и при both");
    // Не ролик, а текст: размеров у него нет, и Telegram (как и подделка) принимает его квадратом
    // 0:00. Такое сообщение удаляется, ролик уходит заново, один раз.
    assert.deepEqual(videos, ["b.mp4", "b.mp4", "c.mp4", "c.mp4"], "плеером: при video и both, квадрат 0:00 — ещё раз");
    assert.equal(t.api.calls.filter((c) => c.method === "deleteMessage").length, 2, "квадрат 0:00 удалён");
    assert.ok(t.api.sent("sendVideo").some((b) => b.fileName === "c.mp4" && b.caption === "оба"), "подпись — у видео");
    assert.ok(!t.api.sent("sendDocument").some((b) => b.fileName === "c.mp4" && b.caption), "исходник при both без повтора подписи");
  } finally { await t.close(); }
});

// Кружок: текст — отдельным сообщением, сбой сборки — в чат не уходит ничего.
test("reply: video note — ролик уходит кружком, сбой не оставляет в чате половину ответа", { skip: hasFfmpegForNotes() ? false : "нет ffmpeg" }, async () => {
  const t = await setup();
  try {
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=d=2:s=180x320:r=10", "-pix_fmt", "yuv420p", join(t.workDir, "clip.mp4")], { windowsHide: true });
    writeFileSync(join(t.workDir, "bad.mp4"), "fake mp4");
    writeFileSync(join(t.workDir, "n.txt"), "текст");
    t.api.push(dm(STRANGER, [
      DO({ call: "reply", args: { text: "вот кружок", files: [join(t.workDir, "clip.mp4")], video: "note" } }),
      DO({ call: "reply", args: { text: "", files: [join(t.workDir, "clip.mp4")], video: "note" } }),
      DO({ call: "reply", args: { text: "сломанный", files: [join(t.workDir, "bad.mp4")], video: "note" } }),
      DO({ call: "reply", args: { text: "не ролик", files: [join(t.workDir, "n.txt")], video: "note" } }),
    ].join("\n")));
    const turn = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.results?.length === 4), 60_000, "ход с кружком");
    assert.deepEqual(turn.results.map((r) => r.isError), [false, false, true, true], JSON.stringify(turn.results));
    const notes = t.api.sent("sendVideoNote");
    assert.equal(notes.length, 2);
    assert.deepEqual([notes[0].fileName, String(notes[0].length), String(notes[0].duration), notes[0].caption], ["note.mp4", "640", "2", undefined]);
    const texts = t.api.sent("sendMessage").map((b) => b.text);
    assert.ok(texts.includes("вот кружок"), "текст — отдельным сообщением");
    assert.ok(!texts.includes("сломанный") && !texts.includes("не ролик") && !texts.includes(""), JSON.stringify(texts));
    assert.equal(t.api.sent("sendDocument").length, 0);
  } finally { await t.close(); }
});

// Переписка глазами человека (console-core/chat-log.mjs): чем стал файл, реакции, только свой чат.
test("chat_history: отправленное видно, каким его показал Telegram; реакция — со следующим сообщением; чужой чат не виден", async () => {
  const t = await setup();
  try {
    writeFileSync(join(t.workDir, "a.png"), "picture bytes");
    t.api.push(dm(OWNER, "секрет владельца"));
    t.api.push(dm(STRANGER, DO({ call: "reply", args: { text: "Вот", files: [join(t.workDir, "a.png")] } })));
    const first = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.results?.length === 1), 15_000, "ход с фото");
    const reply = first.results[0].text;
    const id = /^sent \(id: (\d+)\)\nВ чате у человека это выглядит так:\n#\1 .* ты: \[фото, 800×600/.exec(reply)?.[1];
    assert.ok(id, reply);
    // Ходы только этого чата, по порядку записи: чат владельца идёт параллельно (его ход и
    // напоминание «ничего не отправлено») и под нагрузкой CI заканчивается позже — общий счёт
    // ходов рос без реакции. Сессия владельца узнаётся по его сообщению, напоминание — в ней же.
    const strangerTurns = () => {
      const all = t.turns();
      const owner = new Set(all.filter((e) => e.ev === "turn" && e.text.includes(`user_id="${OWNER}"`)).map((e) => e.sid));
      return all.filter((e) => e.ev === "turn" && !owner.has(e.sid));
    };
    const before = strangerTurns().length;
    // Без паузы «чтобы ничего не случилось»: роутер принял реакцию (offset за ней — она уже в
    // очереди чата), затем следующее сообщение. Ход с перепиской обязан быть СЛЕДУЮЩИМ ходом
    // этого чата и нести реакцию; начни реакция свой ход, он записался бы раньше.
    const reaction = t.api.push({ message_reaction: { chat: { id: STRANGER, type: "private" }, message_id: Number(id), user: { id: STRANGER, username: "x\"y" }, new_reaction: [{ type: "emoji", emoji: "👍" }] } });
    await waitFor(() => t.router.offset > reaction.update_id, 15_000, "реакция принята");
    t.api.push(dm(STRANGER, [DO({ call: "chat_history", args: {} }), DO({ call: "chat_history", args: { message_id: id } }), DO({ call: "chat_history", args: { query: "секрет", chat_id: String(OWNER) } })].join("\n")));
    const turn = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.results?.length === 3), 15_000, "ход с перепиской");
    assert.equal(strangerTurns().findIndex((e) => e.results?.length === 3), before, "реакция хода не начинает");
    assert.match(turn.text, /reactions="👍 от x_y на твоё #\d+ «фото/);
    const [page, opened, search] = turn.results.map((r) => r.text);
    assert.match(page, /ты \(реакция 👍 от x"y\): \[фото, 800×600/);
    assert.ok(!page.includes("секрет владельца"));
    assert.equal(readFileSync(/Telegram: (.+)$/.exec(opened)[1], "utf8"), "picture bytes", "файл — из Telegram");
    assert.match(search, /^Найдено: 1\./, "только собственный вопрос этого чата");
    assert.ok(!search.includes("владельца"));
    assert.deepEqual(t.api.calls.find((c) => c.method === "getUpdates").body.allowed, ["message", "edited_message", "message_reaction", "callback_query"]);
  } finally { await t.close(); }
});

// Альбом (14.11.2026): картинки подряд — одним сообщением, порядок файлов сохранён.
test("reply: картинки подряд уходят альбомом, документ разрывает серию", async () => {
  const t = await setup();
  try {
    for (const n of ["a.png", "b.jpg", "c.txt", "d.png", "e.png", "f.png"]) writeFileSync(join(t.workDir, n), "fake");
    t.api.push(dm(STRANGER, [
      DO({ call: "reply", args: { text: "Серия", files: ["a.png", "b.jpg", "c.txt", "d.png"].map((n) => join(t.workDir, n)) } }),
    ].join("\n")));
    const turn = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.results?.length === 1), 15_000, "ход с альбомом");
    assert.deepEqual(turn.results.map((r) => r.isError), [false], JSON.stringify(turn.results));
    const order = t.api.calls.filter((c) => /^send(MediaGroup|Photo|Document)$/.test(c.method)).map((c) => `${c.method}:${c.body.fileNames.join("+")}`);
    assert.deepEqual(order, ["sendMediaGroup:a.png+b.jpg", "sendDocument:c.txt", "sendPhoto:d.png"]);
    const album = t.api.sent("sendMediaGroup")[0];
    assert.deepEqual(album.media.map((m) => [m.type, m.media, m.caption ?? null]), [["photo", "attach://p0", "Серия"], ["photo", "attach://p1", null]], "подпись у первой картинки");
    assert.match(turn.results[0].text ?? JSON.stringify(turn.results[0]), /4 parts/, "id каждого фото альбома засчитан");

    t.api.rejectAlbums();
    t.api.push(dm(STRANGER, DO({ call: "reply", args: { text: "Ещё", files: ["e.png", "f.png"].map((n) => join(t.workDir, n)) } })));
    await waitFor(() => t.api.sent("sendPhoto").some((b) => b.fileName === "f.png"), 15_000, "фолбэк по одной");
    assert.deepEqual(t.api.sent("sendPhoto").map((b) => b.fileName), ["d.png", "e.png", "f.png"], "отклонённый альбом ушёл по одной");
    assert.equal(t.api.sent("sendPhoto").find((b) => b.fileName === "e.png").caption, "Ещё", "подпись не потерялась");
  } finally { await t.close(); }
});

// GIF — анимацией (sendAnimation): sendPhoto оставил бы первый кадр. Правило — общее
// fileKindOf (console-core/telegram-chat-actions.mjs), у моста Codex и плагина то же.
test("reply: .gif — анимацией, .png/.jpg/.webp — фото, .mp4 по video — видео, остальное — документом", async () => {
  const t = await setup();
  try {
    const names = ["a.gif", "b.png", "e.mp4", "c.JPG", "f.txt", "d.webp"];
    for (const n of names) writeFileSync(join(t.workDir, n), "fake");
    t.api.push(dm(STRANGER, DO({ call: "reply", args: { text: "Виды", files: names.map((n) => join(t.workDir, n)), video: "video" } })));
    const turn = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.results?.length === 1), 60_000, "ход с файлами");
    assert.deepEqual(turn.results.map((r) => r.isError), [false], JSON.stringify(turn.results));
    // Ролик из текста ушёл квадратом 0:00 и переотправлен (см. тест видео) — здесь важен первый вызов на файл.
    const order = [...new Set(t.api.calls.filter((c) => /^send(Animation|MediaGroup|Photo|Document|Video)$/.test(c.method)).map((c) => `${c.method}:${c.body.fileNames.join("+")}`))];
    assert.deepEqual(order, ["sendAnimation:a.gif", "sendPhoto:b.png", "sendVideo:e.mp4", "sendPhoto:c.JPG", "sendDocument:f.txt", "sendPhoto:d.webp"]);
    assert.equal(t.api.sent("sendAnimation")[0].caption, "Виды", "подпись — у первого файла, анимации");

    t.api.push(dm(STRANGER, DO({ call: "reply", args: { text: "Серия", files: ["b.png", "a.gif", "c.JPG", "d.webp"].map((n) => join(t.workDir, n)) } })));
    await waitFor(() => t.api.sent("sendMediaGroup").length === 1, 15_000, "альбом");
    assert.deepEqual(t.api.sent("sendMediaGroup")[0].fileNames, ["c.JPG", "d.webp"], "GIF в альбом не входит и разрывает серию");
    assert.deepEqual(t.api.sent("sendAnimation").map((b) => b.fileName), ["a.gif", "a.gif"]);
  } finally { await t.close(); }
});

// Живой случай 02.11.2026: в группе попросили PDF — «создание файлов мне закрыто».
// Ограниченный чат пишет HTML в свою папку файлов, а PDF печатает роутер.
const hasBrowser = (await import("../claude-router/pdf-render.mjs")).findBrowser() !== null;
test("make_pdf: HTML из папки файлов чата — в PDF и в чат; файл другого чата — отказ", { skip: hasBrowser ? false : "нет Edge/Chrome" }, async () => {
  const t = await setup();
  try {
    t.api.push(dm(STRANGER, "первое"));
    await waitFor(() => t.turns().some((e) => e.ev === "turn"), 15_000, "ход");
    const outbox = join(t.stateDir, "chats", `dm-${STRANGER}`, "outbox");
    mkdirSync(outbox, { recursive: true });
    writeFileSync(join(outbox, "doc.html"), "<!doctype html><meta charset=utf-8><h1>Ответ</h1>");
    const ownerOutbox = join(t.stateDir, "chats", `dm-${OWNER}`, "outbox");
    mkdirSync(ownerOutbox, { recursive: true });
    writeFileSync(join(ownerOutbox, "their.html"), "<h1>чужое</h1>");
    t.api.push(dm(STRANGER, [
      DO({ call: "make_pdf", args: { html_file: join(outbox, "doc.html"), name: "otvet" } }),
      DO({ call: "make_pdf", args: { html_file: join(ownerOutbox, "their.html") } }),
      DO({ call: "reply", args: { text: "держи", files: [join(outbox, "otvet.pdf")] } }),
    ].join("\n")));
    const turn = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.results?.length === 3), 60_000, "ход с PDF");
    assert.equal(turn.results[0].isError, false, turn.results[0].text);
    assert.equal(turn.results[0].text, join(outbox, "otvet.pdf"));
    assert.equal(turn.results[1].isError, true, "HTML из папки другого чата");
    assert.equal(turn.results[2].isError, false, turn.results[2].text);
    assert.ok(t.api.sent("sendDocument").some((b) => b.fileName === "otvet.pdf"), "PDF ушёл в чат");
    assert.ok(readFileSync(join(outbox, "otvet.pdf")).subarray(0, 5).toString() === "%PDF-");
  } finally { await t.close(); }
});

test("файлы-секреты проекта (.env, ключи, .ssh) чату не владельца не уходят; владельцу — можно", async () => {
  const t = await setup();
  try {
    writeFileSync(join(t.workDir, ".env"), "API_KEY=секрет");
    mkdirSync(join(t.workDir, ".ssh"), { recursive: true });
    writeFileSync(join(t.workDir, ".ssh", "config"), "Host x");
    writeFileSync(join(t.workDir, "deploy.pem"), "-----BEGIN-----");
    symlinkSync(join(t.workDir, ".ssh"), join(t.workDir, "docs"), "junction"); // безобидное имя, настоящий путь — .ssh
    t.api.push(dm(STRANGER, [".env", join(".ssh", "config"), "deploy.pem", join("docs", "config"), "readme.txt"].map((f) => DO({ call: "reply", args: { text: f, files: [join(t.workDir, f)] } })).join("\n")));
    const turn = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.results?.length === 5), 15_000, "ход гостя");
    assert.deepEqual(turn.results.map((r) => r.isError), [true, true, true, true, false], JSON.stringify(turn.results));
    assert.match(turn.results[0].text, /похож на секрет/);
    assert.ok(!t.api.sent("sendDocument").some((b) => b.fileName === ".env" || b.fileName === "config"));
    t.api.push(dm(OWNER, DO({ call: "reply", args: { text: "мой ключ", files: [join(t.workDir, ".env")] } })));
    const own = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.results?.[0]?.text && e.text.includes("мой ключ")), 15_000, "ход владельца");
    assert.equal(own.results[0].isError, false, "владелец сам решает, что ему прислать");
  } finally { await t.close(); }
});

// Опрос (16.12.2026): send_poll выкладывает опрос в этот чат, stop_poll — только свой.
test("опрос: send_poll уходит в этот чат с вариантами; stop_poll чужого сообщения отвергнут", async () => {
  const t = await setup();
  try {
    const mine = t.api.push(dm(OWNER, [
      DO({ call: "send_poll", args: { question: "Когда созвон?", options: ["утром", "вечером"], anonymous: false, chat_id: String(STRANGER) } }),
      DO({ call: "send_poll", args: { question: "Один вариант", options: ["только"] } }),
    ].join("\n")));
    const turn = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.results?.length === 2), 15_000, "ход с опросом");
    const polls = t.api.sent("sendPoll");
    assert.equal(polls.length, 1, "неверный опрос не ушёл");
    assert.equal(String(polls[0].chat_id), String(OWNER), "подставленный chat_id не увёл опрос");
    assert.deepEqual(polls[0].options, [{ text: "утром" }, { text: "вечером" }]);
    assert.equal(polls[0].is_anonymous, false);
    assert.match(turn.results[0].text, /опрос отправлен \(id: \d+\)/);
    assert.equal(turn.results[1].isError, true);
    assert.match(turn.results[1].text, /от 2 до 12/);
    t.api.push(dm(OWNER, DO({ call: "stop_poll", args: { message_id: String(mine.message.message_id) } })));
    const stop = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.text.includes("stop_poll") && e.results?.length), 15_000, "ход с закрытием");
    assert.equal(stop.results[0].isError, true, "сообщение человека — не свой опрос");
    assert.equal(t.api.sent("stopPoll").length, 0);
    const pollId = /id: (\d+)/.exec(turn.results[0].text)[1];
    t.api.push(dm(OWNER, DO({ call: "stop_poll", args: { message_id: pollId } })));
    const result = await waitFor(() => t.turns().find((e) => e.ev === "turn" && e.text.includes(`"message_id":"${pollId}"`) && e.results?.length), 15_000, "ход с итогами");
    assert.equal(t.api.sent("stopPoll").length, 1, JSON.stringify(result.results));
    assert.match(result.results[0].text, /опрос закрыт[\s\S]*1\. да \(голосов: 2\)[\s\S]*2\. нет \(голосов: 1\)/);
  } finally { await t.close(); }
});
