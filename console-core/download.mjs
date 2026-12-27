// Скачивание частей, которые панель ставит сама (распознавание голоса — voice-runtime.mjs,
// движок и модели — model-install.mjs): во временный <файл>.part → sha256 → переименование.
//
// Докачка — заголовком Range с размера .part. Каждая попытка идёт по ИСХОДНОМУ адресу, а не по
// месту, куда он перенаправил: у Hugging Face это подписанная ссылка CDN с коротким сроком, и
// докачка через час по старой ссылке получила бы 403 (PLAN 1.4: «новая подписанная ссылка
// перед каждой докачкой»). Обрыв связи посреди файла (retries > 0) — новая попытка с места
// обрыва; ответ сервера 4xx — сразу отказ, 5xx и 429 — ещё попытка. .part между запусками
// панели сохраняется: следующая установка продолжит с того же места.
//
// Скачивает Node (fetch), а не браузер и не Проводник: у файла нет пометки «из интернета»
// (Mark of the Web), и SmartScreen не спрашивает про программу движка.

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";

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
  if (signal?.aborted) { fail(abortError()); return; }
  const timer = setTimeout(() => { signal?.removeEventListener?.("abort", onAbort); ok(); }, ms);
  const onAbort = () => { clearTimeout(timer); fail(abortError()); };
  signal?.addEventListener?.("abort", onAbort, { once: true });
});

function partSize(part) {
  try { return statSync(part).size; } catch { return 0; }
}

/**
 * Скачать url в dest через dest.part с докачкой (Range) и проверкой sha256. Бросает с
 * понятной причиной («HTTP 404», «sha256 mismatch for <файл>», code ABORTED); при
 * несовпадении sha .part стирается, при обрыве и отмене — остаётся для докачки.
 *
 * onProgress(done, total, {speed, eta}). size — ожидаемый размер (если сервер его не назвал;
 * больше него .part не бывает). retries — сколько раз ещё пробовать после обрыва.
 */
export async function download(url, dest, sha256, {
  fetchImpl = fetch, onProgress = () => {}, size = 0, signal = null, retries = 0, retryDelayMs = 1_000, userAgent = "Liver", now = () => Date.now(),
} = {}) {
  const part = `${dest}.part`;
  mkdirSync(dirname(dest), { recursive: true });
  const meter = rateMeter({ now });
  const expected = Number(size) || 0;
  let restarted = false;
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw abortError();
    let have = partSize(part);
    if (expected && have > expected) { rmSync(part, { force: true }); have = 0; }
    if (expected && have === expected) break; // уже всё скачано — осталось сверить
    const headers = { "User-Agent": userAgent };
    if (have) headers.Range = `bytes=${have}-`;
    let res;
    try {
      res = await fetchImpl(url, { headers, redirect: "follow", ...(signal ? { signal } : {}) });
    } catch (error) {
      if (signal?.aborted) throw abortError();
      if (attempt < retries) { await wait(retryDelayMs, signal); continue; }
      throw error;
    }
    if (res.status === 416 && !restarted) { restarted = true; rmSync(part, { force: true }); attempt--; continue; }
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      if ((res.status >= 500 || res.status === 429) && attempt < retries) { await wait(retryDelayMs, signal); continue; }
      throw new Error(`HTTP ${res.status}`);
    }
    const append = Boolean(have) && res.status === 206;
    if (append) {
      // Сервер обязан продолжить ровно с нашего места; иначе — один раз заново с нуля.
      const from = /^bytes (\d+)-/.exec(res.headers.get("content-range") ?? "");
      if (from && Number(from[1]) !== have) {
        await res.body?.cancel?.().catch(() => {});
        if (restarted) throw new Error(`bad range from server for ${url.split("/").pop()}`);
        restarted = true; rmSync(part, { force: true }); attempt--; continue;
      }
    }
    if (!append) have = 0;
    const length = Number(res.headers.get("content-length") ?? 0);
    const total = (length ? length + have : 0) || expected;
    const out = createWriteStream(part, { flags: append ? "a" : "w" });
    let done = have;
    let dropped = null;
    try {
      for await (const chunk of res.body) {
        if (!out.write(chunk)) await new Promise((ok) => out.once("drain", ok));
        done += chunk.length;
        if (expected && done > expected) throw new Error(`size mismatch for ${url.split("/").pop()}`);
        onProgress(done, total, meter(done, total));
      }
    } catch (error) {
      dropped = error;
    } finally { await new Promise((ok) => out.end(ok)); }
    if (signal?.aborted) throw abortError();
    if (dropped && /size mismatch/.test(dropped.message)) { rmSync(part, { force: true }); throw dropped; }
    if (!dropped && total && done < total) dropped = new Error(`connection closed at ${done} of ${total} bytes`);
    if (dropped) {
      if (attempt < retries) { await wait(retryDelayMs, signal); continue; }
      throw dropped;
    }
    break;
  }
  const got = await sha256File(part);
  if (got !== String(sha256).toLowerCase()) { rmSync(part, { force: true }); throw new Error(`sha256 mismatch for ${url.split("/").pop()}`); }
  renameSync(part, dest);
  return dest;
}
