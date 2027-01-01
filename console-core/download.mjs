// Скачивание частей, которые панель ставит сама (распознавание голоса — voice-runtime.mjs,
// движок и модели — model-install.mjs): во временный <файл>.part → sha256 → переименование.
//
// Докачка — заголовком Range с размера .part. Каждая попытка идёт по ИСХОДНОМУ адресу, а не по
// месту, куда он перенаправил: у Hugging Face это подписанная ссылка CDN с коротким сроком, и
// докачка через час по старой ссылке получила бы 403 (PLAN 1.4: «новая подписанная ссылка
// перед каждой докачкой»). Обрыв связи посреди файла (retries > 0) — новая попытка с места
// обрыва; ответ сервера 4xx — сразу отказ, 5xx, 429 и 408 — ещё попытка. .part между запусками
// панели сохраняется: следующая установка продолжит с того же места. Кончилось место на диске — .part
// стирается: иначе он держал бы диск полным.
//
// Сеть — console-core/system-fetch.mjs: прокси тот же, что у git. Замолчавшее соединение обрывается через
// минуту. Общий срок и отмена — signal вызывающего: AbortSignal.timeout значит «не успело», иное — отмена.
//
// Скачивает Node, а не браузер и не Проводник: у файла нет пометки «из интернета»
// (Mark of the Web), и SmartScreen не спрашивает про программу движка.

import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, renameSync, rmSync, statSync, statfsSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname } from "node:path";

import { isTransientFsError, retryBusy } from "./fsutil.mjs";
import { systemFetch } from "./system-fetch.mjs";

/** Столько молчания — и соединение считается мёртвым. */
const STALL_MS = 60_000;
const NO_ROOM = new Set(["ENOSPC", "EDQUOT"]);

/**
 * Почему не скачалось: reason "network" — связь, прокси, срок; "http" — отказ сервера (status); "wrong" — не
 * тот файл; "no_space" — место на диске (need и free, байты; free — null, если не узнать); "disk" — файл не
 * записать: нет прав, держит другая программа. passing — со временем пройдёт само. Слова каждому — у того,
 * кто скачивал.
 */
export class DownloadError extends Error {
  constructor(reason, message, { status = 0, need = 0, free = null, busy = false, cause } = {}) {
    super(message, { cause });
    Object.assign(this, { reason, status, need, free, passing: reason === "network" || status >= 500 || status === 429 || status === 408 || busy });
  }
}

/** Не дала сеть (или сервер временно не отвечает): с другой сетью или позже скачается. */
export const isNetworkFault = (error) => error instanceof DownloadError && error.passing && error.reason !== "disk";

/** Свободно на диске папки dir, байты; не узнать — null. */
export function diskFree(dir) {
  try { const s = statfsSync(dir); return Number(s.bavail) * Number(s.bsize); } catch { return null; }
}

export function sha256File(path) {
  return new Promise((ok, fail) => {
    const hash = createHash("sha256");
    createReadStream(path).on("data", (c) => hash.update(c)).on("error", fail).on("end", () => ok(hash.digest("hex")));
  });
}

/** Ошибка отмены: её узнают по code, текст — для журнала. */
export function abortError() {
  const error = new Error("download cancelled");
  error.code = "ABORTED";
  return error;
}

/**
 * Скорость и оставшееся время по окну последних секунд: {speed (байт/с), eta (с) | null}.
 * Первая точка — с чего начали (докачанное раньше в скорость не входит).
 */
export function rateMeter({ now = () => Date.now(), windowMs = 5_000 } = {}) {
  const samples = [];
  return (done, total) => {
    const t = now();
    samples.push([t, done]);
    while (samples.length > 2 && t - samples[0][0] > windowMs) samples.shift();
    const [t0, d0] = samples[0];
    const speed = t > t0 ? Math.max(0, Math.round(((done - d0) * 1000) / (t - t0))) : 0;
    const eta = speed > 0 && total > done ? Math.ceil((total - done) / speed) : null;
    return { speed, eta };
  };
}

const wait = (ms, signal) => new Promise((ok, fail) => {
  if (signal?.aborted) { fail(stopped(signal)); return; }
  const timer = setTimeout(() => { signal?.removeEventListener?.("abort", onAbort); ok(); }, ms);
  const onAbort = () => { clearTimeout(timer); fail(stopped(signal)); };
  signal?.addEventListener?.("abort", onAbort, { once: true });
});

function partSize(part) {
  try { return statSync(part).size; } catch { return 0; }
}

/** Почему прервано: вышел общий срок вызывающего или он отменил. */
const stopped = (signal) => (signal.reason?.name === "TimeoutError" ? new DownloadError("network", "the download took too long") : abortError());

/** Дождаться promise, пока не отменили и соединение не молчит дольше ms. */
function within(promise, { ms, signal }) {
  let timer = null;
  let onAbort = null;
  const end = new Promise((_, fail) => {
    timer = setTimeout(() => fail(new DownloadError("network", `no data for ${ms / 1000} s`)), ms);
    onAbort = () => fail(stopped(signal));
    if (signal?.aborted) onAbort(); // отменили между двумя кусками
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([promise, end]).finally(() => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); });
}

const failureOf = (error) => (error instanceof DownloadError ? error : new DownloadError("network", String(error?.cause?.message || error?.message || error), { cause: error }));

/** Сделать с файлом step(); сбой — словом: место, занятый файл или права. */
async function onDisk(dest, step, need = 0) {
  try { return await step(); } catch (error) {
    if (NO_ROOM.has(error?.code)) throw new DownloadError("no_space", error.message, { need, free: diskFree(dirname(dest)), cause: error });
    throw new DownloadError("disk", String(error?.message ?? error), { busy: isTransientFsError(error), cause: error });
  }
}

/**
 * Скачать url в dest через dest.part с докачкой (Range) и проверкой sha256. Бросает DownloadError
 * («HTTP 404», «sha256 mismatch for <файл>») или отмену (code ABORTED); при несовпадении sha и
 * нехватке места .part стирается, при обрыве и отмене — остаётся для докачки.
 *
 * sha256 null — сумма неизвестна: файл проверит вызывающий, до запуска и до доверия.
 * onProgress(done, total, {speed, eta}). size — ожидаемый размер (если сервер его не назвал;
 * больше него .part не бывает). retries — сколько раз ещё пробовать после обрыва. spare(total) —
 * сколько места, кроме самого файла, нужно, чтобы его потом поставить.
 */
export async function download(url, dest, sha256, {
  fetchImpl = systemFetch, onProgress = () => {}, size = 0, signal = null, retries = 0, retryDelayMs = 1_000, userAgent = "Liver", now = () => Date.now(),
  stallMs = STALL_MS, spare = () => 0, freeBytes = diskFree,
} = {}) {
  const part = `${dest}.part`;
  const name = url.split("/").pop();
  const drop = () => onDisk(dest, () => retryBusy(() => rmSync(part, { force: true })));
  await onDisk(dest, () => mkdirSync(dirname(dest), { recursive: true }));
  const meter = rateMeter({ now });
  const expected = Number(size) || 0;
  let restarted = false;

  async function save(body, { have, append, total }) {
    const room = Math.max(0, total - have);
    const file = await onDisk(dest, () => open(part, append ? "a" : "w"), room);
    let done = have;
    try {
      const chunks = body?.[Symbol.asyncIterator]();
      for (;;) {
        const { value: chunk, done: end } = chunks ? await within(chunks.next(), { ms: stallMs, signal }) : { done: true };
        if (end) break;
        done += chunk.length;
        if (expected && done > expected) throw new DownloadError("wrong", `size mismatch for ${name}`);
        await onDisk(dest, () => file.writeFile(chunk), room);
        onProgress(done, total, meter(done, total));
      }
    } finally { await onDisk(dest, () => file.close(), room); }
    if (total && done < total) throw new DownloadError("network", `connection closed at ${done} of ${total} bytes`);
  }

  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw stopped(signal);
    let have = partSize(part);
    if (expected && have > expected) { await drop(); have = 0; }
    if (expected && have === expected) break; // уже всё скачано — осталось сверить
    const headers = { "User-Agent": userAgent, ...(have ? { Range: `bytes=${have}-` } : {}) };
    const life = new AbortController(); // конец попытки закрывает и её соединение
    try {
      const res = await within(fetchImpl(url, { headers, redirect: "follow", signal: life.signal }), { ms: stallMs, signal });
      // Сервер обязан продолжить ровно с нашего места; иначе — один раз заново с нуля.
      const append = Boolean(have) && res.status === 206;
      const from = append ? /^bytes (\d+)-/.exec(res.headers.get("content-range") ?? "") : null;
      const elsewhere = Boolean(from) && Number(from[1]) !== have;
      if (elsewhere && restarted) throw new DownloadError("wrong", `bad range from server for ${name}`);
      if (elsewhere || (res.status === 416 && !restarted)) { restarted = true; await drop(); attempt--; continue; }
      if (!res.ok) throw new DownloadError("http", `HTTP ${res.status}`, { status: res.status });
      if (!append) have = 0;
      const length = Number(res.headers.get("content-length") ?? 0);
      const total = (length ? length + have : 0) || expected;
      const need = total ? total - have + spare(total) : 0;
      const free = need ? freeBytes(dirname(dest)) : null;
      if (free !== null && free < need) throw new DownloadError("no_space", "not enough disk space", { need, free });
      await save(res.body, { have, append, total });
      break;
    } catch (error) {
      if (signal?.aborted) throw stopped(signal);
      const failure = failureOf(error);
      // Не стёрся — важнее, почему не скачалось: эту причину и говорим.
      if ((failure.reason === "no_space" && failure.cause) || /^size mismatch/.test(failure.message)) await drop().catch(() => {}); // сотрёт следующая попытка
      if (!failure.passing || attempt >= retries) throw failure;
      await wait(retryDelayMs, signal);
    } finally { life.abort(); }
  }
  if (sha256) {
    const got = await onDisk(dest, () => retryBusy(() => sha256File(part)));
    if (got !== String(sha256).toLowerCase()) { await drop().catch(() => {}); /* причина важнее */ throw new DownloadError("wrong", `sha256 mismatch for ${name}`); }
  }
  await onDisk(dest, () => retryBusy(() => renameSync(part, dest)));
  return dest;
}
