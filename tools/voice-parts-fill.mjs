// Внести собранные архивы распознавания голоса в таблицу console-core/voice-parts.json
// (docs/РАЗРАБОТКА.md, «Сборка распознавания голоса»): после
//   gh run download <номер> -D voice-files
//   node tools/voice-parts-fill.mjs voice-files
// у каждой цели — [файл, sha256, размер]: основные сборки — в engine.targets, для видеокарты —
// в gpu.targets.<цель>.<vulkan|cuda>. sha256 считается здесь и сверяется с файлом .sha256 из
// запуска: не совпало — таблица не меняется. Версия архивов должна совпадать с version таблицы.

import { createHash } from "node:crypto";
import { createReadStream, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { isMain } from "../console-core/platform/is-main.mjs";

const PARTS = join(dirname(fileURLToPath(import.meta.url)), "..", "console-core", "voice-parts.json");
const NAME = /^whisper-(\d+\.\d+\.\d+)-((?:win32|darwin|linux)-(?:x64|arm64))(?:-(vulkan|cuda))?\.(?:zip|tar\.gz)$/;

/**
 * Чистое: таблица parts с архивами files ([{name, sha256, size}]). Чужое имя, другая версия,
 * сборка для видеокарты под цель без основной сборки — ошибка. → новая таблица.
 */
export function fillVoiceParts(parts, files) {
  const next = structuredClone(parts);
  next.gpu ??= {};
  next.gpu.targets ??= {};
  for (const { name, sha256, size } of files) {
    const m = NAME.exec(name);
    if (!m) throw new Error(`не архив распознавания: ${name}`);
    const [, version, target, backend] = m;
    if (version !== parts.version) throw new Error(`${name}: версия ${version}, а в таблице ${parts.version}`);
    if (!/^[0-9a-f]{64}$/.test(sha256) || !Number.isInteger(size) || size <= 0) throw new Error(`${name}: нет sha256 или размера`);
    const entry = [name, sha256, size];
    if (!backend) next.engine.targets[target] = entry;
    else {
      if (!next.engine.targets[target]) throw new Error(`${name}: для ${target} нет основной сборки`);
      next.gpu.targets[target] = { ...next.gpu.targets[target], [backend]: entry };
    }
  }
  return next;
}

function sha256(path) {
  return new Promise((ok, fail) => {
    const hash = createHash("sha256");
    createReadStream(path).on("error", fail).on("data", (c) => hash.update(c)).on("end", () => ok(hash.digest("hex")));
  });
}

function archives(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return archives(p);
    return NAME.test(e.name) ? [p] : [];
  });
}

if (isMain(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) { console.error("node tools/voice-parts-fill.mjs <папка с архивами из gh run download>"); process.exit(2); }
  const files = [];
  for (const path of archives(dir)) {
    const sum = await sha256(path);
    const stated = readFileSync(`${path}.sha256`, "utf8").trim().split(/\s+/)[0];
    if (stated !== sum) throw new Error(`${basename(path)}: sha256 ${sum}, а запуск записал ${stated}`);
    files.push({ name: basename(path), sha256: sum, size: statSync(path).size });
  }
  if (!files.length) throw new Error(`в ${dir} нет архивов whisper-<версия>-<цель>[-vulkan|-cuda]`);
  const next = fillVoiceParts(JSON.parse(readFileSync(PARTS, "utf8").replace(/^\uFEFF/, "")), files);
  writeFileSync(PARTS, `${JSON.stringify(next, null, 2)}\n`);
  for (const f of files) console.log(`${f.name}  ${(f.size / 1e6).toFixed(1)} МБ  ${f.sha256}`);
}
