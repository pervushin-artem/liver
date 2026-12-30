import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { appendFile, mkdtemp, mkdir, open, rename, symlink, writeFile,  } from "node:fs/promises";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createOutboundFileSnapshotter,
  MAX_OUTBOUND_FILE_BYTES,
  snapshotOutboundFile,
} from "../console-core/outbound-file-snapshot.mjs";

let passed = 0;
let failed = 0;

function check(name, condition, details = "") {
  if (condition) {
    passed++;
    console.log(`  OK   ${name}`);
  } else {
    failed++;
    console.log(`  ПРОВАЛ ${name}${details ? `: ${details}` : ""}`);
  }
}

async function rejects(name, action, pattern) {
  try {
    await action();
    check(name, false, "ожидался отказ");
  } catch (error) {
    const message = String(error?.message || error);
    check(name, pattern.test(message), message);
  }
}

const root = await mkdtemp(join(tmpdir(), "codex-outbound-snapshot-"));
const outbox = join(root, "outbox");
const outside = join(root, "outside");
await mkdir(outbox, { recursive: true });
await mkdir(outside, { recursive: true });

try {
  console.log("Immutable snapshot:");
  const originalPath = join(outbox, "cover.png");
  const originalBytes = Buffer.from("original branded cover");
  await writeFile(originalPath, originalBytes);
  const snapshot = await snapshotOutboundFile(originalPath, { allowedRoots: [outbox] });
  check("snapshot содержит ровно проверенные байты", snapshot.bytes.equals(originalBytes));
  check("size получен из fstat", snapshot.size === originalBytes.length);
  check(
    "SHA-256 соответствует snapshot",
    snapshot.sha256 === createHash("sha256").update(originalBytes).digest("hex"),
  );
  check("метаданные snapshot заморожены", Object.isFrozen(snapshot));

  const replacedPath = join(outbox, "cover-before-replacement.png");
  await rename(originalPath, replacedPath);
  await writeFile(originalPath, "replacement from the same path");
  check(
    "подмена пути после snapshot не меняет его байты",
    snapshot.bytes.equals(originalBytes),
  );
  check(
    "подмена пути после snapshot не меняет его hash",
    snapshot.sha256 === createHash("sha256").update(originalBytes).digest("hex"),
  );

  console.log("Containment and fstat limits:");
  const secret = join(outside, "secret.txt");
  await writeFile(secret, "outside secret");
  await rejects(
    "прямой путь вне outbox запрещён",
    () => snapshotOutboundFile(secret, { allowedRoots: [outbox] }),
    /вне разрешённого/,
  );

  const escapeDirectory = join(outbox, "escape");
  await symlink(outside, escapeDirectory, process.platform === "win32" ? "junction" : "dir");
  await rejects(
    "symlink/junction escape из outbox запрещён",
    () => snapshotOutboundFile(join(escapeDirectory, "secret.txt"), { allowedRoots: [outbox] }),
    /за пределы разрешённого/,
  );

  const empty = join(outbox, "empty.bin");
  await writeFile(empty, Buffer.alloc(0));
  await rejects(
    "пустой файл запрещён",
    () => snapshotOutboundFile(empty, { allowedRoots: [outbox] }),
    /пуст/,
  );
  await rejects(
    "каталог запрещён",
    () => snapshotOutboundFile(outbox, { allowedRoots: [outbox] }),
    /не обычный файл/,
  );

  const oversized = join(outbox, "oversized.bin");
  const oversizedHandle = await open(oversized, "w");
  try {
    await oversizedHandle.truncate(MAX_OUTBOUND_FILE_BYTES + 1);
  } finally {
    await oversizedHandle.close();
  }
  await rejects(
    "файл больше 49 МБ запрещён до чтения",
    () => snapshotOutboundFile(oversized, { allowedRoots: [outbox] }),
    /больше 49 МБ/,
  );

  console.log("Races after open:");
  const growing = join(outbox, "growing.bin");
  await writeFile(growing, "accepted-size");
  let grewAfterFstat = false;
  const growthSnapshotter = createOutboundFileSnapshotter({
    openFile: async (...args) => {
      const realHandle = await open(...args);
      return {
        stat: async (options) => {
          const info = await realHandle.stat(options);
          if (!grewAfterFstat) {
            grewAfterFstat = true;
            await appendFile(growing, "-growth-after-fstat");
          }
          return info;
        },
        read: (...readArgs) => realHandle.read(...readArgs),
        close: () => realHandle.close(),
      };
    },
  });
  await rejects(
    "рост после первого fstat блокирует snapshot",
    () => growthSnapshotter(growing, { allowedRoots: [outbox] }),
    /изменились|вырос/,
  );
  check("тест действительно вызвал рост после fstat", grewAfterFstat);

  const swapped = join(outbox, "swapped.bin");
  const swappedOriginal = join(outbox, "swapped-original.bin");
  await writeFile(swapped, "safe original");
  let swappedAfterOpen = false;
  const swapSnapshotter = createOutboundFileSnapshotter({
    openFile: async (...args) => {
      const realHandle = await open(...args);
      await rename(swapped, swappedOriginal);
      await writeFile(swapped, "different file at same path");
      swappedAfterOpen = true;
      return realHandle;
    },
  });
  await rejects(
    "подмена имени после open блокирует snapshot",
    () => swapSnapshotter(swapped, { allowedRoots: [outbox] }),
    /изменились|подменены/,
  );
  check("тест действительно подменил путь после open", swappedAfterOpen);

  // Короткие имена 8.3: на раннере GitHub Actions TEMP записан коротким именем (RUNNER~1), и один
  // каталог приходит то коротким путём, то длинным. Проверка — по настоящим путям.
  console.log("Короткие имена 8.3:");
  const longDir = join(root, "long outbox directory name");
  await mkdir(longDir, { recursive: true });
  const shortDir = process.platform === "win32"
    ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[Console]::Out.Write((New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:LONG_DIR).ShortPath)"], { windowsHide: true, encoding: "utf8", env: { ...process.env, LONG_DIR: longDir } }).stdout.trim()
    : "";
  if (!shortDir || shortDir.toLowerCase() === longDir.toLowerCase()) {
    console.log("  SKIP короткие имена на этом томе не создаются");
  } else {
    // Длинный путь — настоящий целиком: сам TEMP раннера уже записан коротким именем.
    const longFile = join(realpathSync.native(longDir), "photo.png");
    await writeFile(longFile, "photo");
    const realFile = realpathSync.native(longFile);
    const viaShortRoot = await snapshotOutboundFile(longFile, { allowedRoots: [shortDir] }).catch((error) => error);
    check("длинный путь внутри корня, заданного коротким именем, разрешён", viaShortRoot.canonicalPath === realFile, String(viaShortRoot?.message ?? ""));
    const viaShortPath = await snapshotOutboundFile(join(shortDir, "photo.png"), { allowedRoots: [shortDir] }).catch((error) => error);
    check("короткий путь при коротком корне разрешён, canonicalPath — настоящий (длинный)", viaShortPath.canonicalPath === realFile, String(viaShortPath?.message ?? ""));
    await rejects(
      "короткое имя не открывает соседний каталог",
      () => snapshotOutboundFile(join(outside, "secret.txt"), { allowedRoots: [shortDir] }),
      /вне разрешённого/,
    );
  }
} finally {
  removeTestDir(root);
}

console.log("");
if (failed) {
  console.log(`ПРОВАЛЕНО проверок: ${failed} из ${failed + passed}`);
  process.exit(1);
}
console.log(`Все проверки пройдены: ${passed}`);
