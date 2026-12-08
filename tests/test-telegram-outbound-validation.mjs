// Execute the bridge's real outbound path validator without importing the
// top-level bridge process (which would start Telegram polling).
import { closeSync, ftruncateSync, mkdtempSync, mkdirSync, openSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = await readFile(join(here, "..", "codex-bridge", "bridge.mjs"), "utf8");
const sendFileUrl = pathToFileURL(join(here, "..", "codex-bridge", "agent-send-file.mjs")).href;
// Папки проекта здесь не проверяются (test-codex-send-file.mjs): без них — только outbox и картинки.
delete process.env.AGENT_PROJECT_DIR;
delete process.env.AGENT_PROJECT_DATA_DIR;
const start = source.indexOf("async function validateOutboundFile");
const end = source.indexOf("async function sendFile", start);
if (start < 0 || end < 0) throw new Error("validateOutboundFile block not found");

const root = mkdtempSync(join(tmpdir(), "codex-telegram-files-"));
// Как в жизни: outbox лежит в state, куда агент пишет, а основа — каталог над state.
const stateDir = join(root, "agent", "state");
const outboxDir = join(stateDir, "outbox");
const generatedImagesRoot = join(root, "generated");
const threadImages = join(generatedImagesRoot, "thread-1");
const outsideDir = join(root, "outside");
mkdirSync(outboxDir, { recursive: true });
mkdirSync(join(stateDir, "images"));
mkdirSync(threadImages, { recursive: true });
mkdirSync(outsideDir, { recursive: true });

const moduleText = `
import { dirname, isAbsolute, join, resolve } from "node:path";
import { snapshotAgentFile } from ${JSON.stringify(sendFileUrl)};
const consoleHome = () => ${JSON.stringify(join(root, "panel"))};
const stateDir = ${JSON.stringify(stateDir)};
const outboxDir = ${JSON.stringify(outboxDir)};
const imagesDir = ${JSON.stringify(join(stateDir, "images"))};
const generatedImagesRoot = ${JSON.stringify(generatedImagesRoot)};
${source.slice(start, end)}
export { validateOutboundFile };
`;
const validator = await import(`data:text/javascript,${encodeURIComponent(moduleText)}`);

let failed = 0;
let passed = 0;
function check(name, condition, details = "") {
  if (condition) {
    passed++;
    console.log(`  OK   ${name}`);
  } else {
    failed++;
    console.log(`  ПРОВАЛ ${name}${details ? `: ${details}` : ""}`);
  }
}
async function rejects(name, path, threadId, pattern) {
  try {
    await validator.validateOutboundFile(path, threadId);
    check(name, false, "ожидался отказ");
  } catch (error) {
    check(name, pattern.test(String(error?.message || error)), String(error?.message || error));
  }
}

try {
  const good = join(outboxDir, "good.png");
  writeFileSync(good, "not empty");
  // canonicalPath — настоящий путь (realpath), а не тот, что передан: TEMP раннера GitHub
  // Actions записан коротким именем 8.3 (RUNNER~1), и путь из него с настоящим не совпадает.
  check("непустой outbox-файл разрешён", (await validator.validateOutboundFile(good, null)).canonicalPath === realpathSync.native(good));

  const generated = join(threadImages, "candidate.png");
  writeFileSync(generated, "candidate");
  await rejects("generated image запрещён без currentThreadId", generated, null, /вне разрешённого/);
  check(
    "generated image текущего thread разрешён для final fallback",
    (await validator.validateOutboundFile(generated, "thread-1")).canonicalPath === realpathSync.native(generated),
  );

  const outside = join(outsideDir, "secret.txt");
  writeFileSync(outside, "outside");
  await rejects("произвольный внешний путь запрещён", outside, null, /вне разрешённого/);

  const empty = join(outboxDir, "empty.png");
  writeFileSync(empty, "");
  await rejects("пустой файл запрещён", empty, null, /пуст/);
  await rejects("каталог вместо файла запрещён", outboxDir, null, /не обычный файл/);
  await rejects("отсутствующий файл запрещён", join(outboxDir, "missing.png"), null, /ENOENT|cannot find/i);

  const oversized = join(outboxDir, "oversized.bin");
  const descriptor = openSync(oversized, "w");
  try {
    // Sparse file: verifies the limit without allocating a 50 MiB buffer.
    ftruncateSync(descriptor, 50 * 1024 * 1024);
  } finally {
    closeSync(descriptor);
  }
  await rejects("файл больше лимита запрещён", oversized, null, /49 МБ/);

  const link = join(outboxDir, "escape.txt");
  try {
    symlinkSync(outside, link, "file");
    await rejects("symlink из outbox наружу запрещён", link, null, /за пределы/);
  } catch (error) {
    if (["EPERM", "EACCES", "UNKNOWN"].includes(error?.code)) {
      console.log("  SKIP symlink: Windows не разрешил создание ссылки");
    } else {
      throw error;
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log("");
if (failed) {
  console.log(`ПРОВАЛЕНО проверок: ${failed} из ${failed + passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);
