// Вложение Telegram файлом (console-core/telegram-download.mjs): одна миллисекунда и один и тот же
// файл не затирают друг друга, предел размера — общего клиента. Сеть — поддельный fetch.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { createTelegramApi } from "../console-core/telegram-api.mjs";
import { fetchTelegramFile, saveTelegramFile } from "../console-core/telegram-download.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const root = mkdtempSync(join(tmpdir(), "tg-download-"));
after(() => removeTestDir(root));
const now = () => 1_700_000_000_000;
const fake = (unique = (id) => `u${id}`) => ({
  call: async (method, { file_id: id }) => ({ file_path: `documents/${id}.p/df`, file_unique_id: unique(id) }),
  download: async (path) => Buffer.from(path),
});

test("20 вложений одной миллисекунды, в том числе одного номера, — 20 целых файлов", async () => {
  const dir = join(root, "inbox");
  const ids = Array.from({ length: 20 }, (_, i) => `f${i}`);
  // Худший случай: Telegram не назвал file_unique_id, имена совпали бы у всех.
  const paths = await Promise.all(ids.map((id) => saveTelegramFile(fake(() => undefined), id, dir, { suffix: ".jpg", now })));
  assert.equal(new Set(paths).size, 20);
  assert.equal(readdirSync(dir).length, 20);
  paths.forEach((path, i) => assert.equal(readFileSync(path, "utf8"), `documents/f${i}.p/df`, "каждому — свои байты"));
});

test("имя: время, номер файла и суффикс; без суффикса — расширение из Telegram без чужих знаков", async () => {
  const name = async (id, options) => basename(await saveTelegramFile(fake(), id, join(root, "names"), { now, ...options }));
  assert.equal(await name("a", { suffix: "-отчёт.pdf" }), "1700000000000-ua-отчёт.pdf");
  assert.equal(await name("a", { suffix: "-отчёт.pdf" }), "1700000000000-ua-2-отчёт.pdf");
  assert.equal(await name("b", {}), "1700000000000-ub.pdf", "из пути Telegram — только буквы и цифры");
  const escape = { ...fake(() => "../../x"), call: async () => ({ file_path: "no-extension", file_unique_id: "../../x" }) };
  assert.equal(basename(await saveTelegramFile(escape, "c", join(root, "names"), { now })), "1700000000000-x.bin");
});

test("предел 20 МБ: по заявленной длине — до чтения тела, по настоящей — после; без file_path — понятная ошибка", async () => {
  let read = 0;
  const api = (length, bytes) => createTelegramApi("123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", {
    fetchImpl: async (url) => (/getFile/.test(url)
      ? { ok: true, status: 200, json: async () => ({ ok: true, result: { file_path: "a.bin", file_unique_id: "u" } }) }
      : { ok: true, status: 200, headers: new Headers(length ? { "content-length": String(length) } : {}), body: null, arrayBuffer: async () => { read += 1; return new ArrayBuffer(bytes); } }),
  });
  const big = 20 * 1024 * 1024 + 1;
  await assert.rejects(fetchTelegramFile(api(big, 1), "x"), /20 МБ/);
  assert.equal(read, 0, "тело не читалось");
  await assert.rejects(saveTelegramFile(api(0, big), "x", join(root, "big")), /20 МБ/);
  assert.equal((await fetchTelegramFile(api(3, 3), "x")).bytes.length, 3);
  await assert.rejects(fetchTelegramFile({ call: async () => ({}) }, "x"), /file_path/);
});
