import { createHash } from "node:crypto";
import { lstat as fsLstat, open as fsOpen, readlink as fsReadlink, realpath as fsRealpath, stat as fsStat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import process from "node:process";

import { readOpenFlags } from "./platform/files.mjs";
import { foldDriveCase } from "./platform/paths.mjs";

// Предел исходящего файла — один у всех отправителей (роутер чатов, мост Codex): Telegram
// принимает от бота файл до 50 МБ, запас — на тело multipart и на то, что МБ у Telegram
// может быть десятичным.
export const MAX_OUTBOUND_FILE_BYTES = 49 * 1024 * 1024;

/** Путь внутри корня (или он сам). На Windows path.relative сравнивает без учёта
 *  регистра. Сравнивать стоит пути одного вида: оба настоящие (realpath) или оба
 *  как заданы — иначе короткое имя 8.3 или ссылка дадут ложный ответ. */
export function isPathInside(candidate, root) {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Настоящий путь корня {base, path}. realpath берётся ТОЛЬКО от base — каталога, в который
 * не пишут ни песочница, ни агент. Хвост от base до path не раскрывается: раскрыть
 * корень, который агент может подменить ссылкой, значит самим объявить разрешённой
 * папку, куда ведёт ссылка (так уходили токены: воспроизведено 30.11.2026).
 */
export function fixedRoot({ base, path }, realBase) {
  if (!isAbsolute(base) || !isAbsolute(path) || !isPathInside(path, base)) throw new Error("корень отправки вне своей основы");
  return join(realBase, relative(resolve(base), resolve(path)));
}

// Цель ссылки — сетевой путь Windows: \\сервер\..., \\?\UNC\..., \??\UNC\....
// Локальные \\?\C:\ и \\.\C:\ — нет.
export function isNetworkTarget(target) {
  const t = String(target);
  if (/^[\\/]\?\?[\\/]UNC[\\/]/i.test(t)) return true;
  return /^[\\/]{2}/.test(t) && !/^[\\/]{2}[?.][\\/][A-Za-z]:/.test(t);
}

const MAX_LINKS = 40;

/**
 * Пройти путь по частям, раскрывая ссылки самим, и отказать, если хоть одна ведёт на
 * сетевой путь. realpath пошёл бы по такой ссылке сам, и обращение к \\сервер\ отдало бы
 * серверу учётные данные Windows ещё до проверки корня. readlink читает только ссылку.
 * Создать ссылку на Windows может администратор или включённый режим разработчика.
 */
export async function assertNoNetworkLinks(path, { lstatPath = fsLstat, readlinkPath = fsReadlink } = {}) {
  let pending = resolve(path);
  for (let links = 0; ; links++) {
    const { root } = parse(pending);
    const parts = pending.slice(root.length).split(/[\\/]+/).filter(Boolean);
    let current = root;
    let jumped = false;
    for (let i = 0; i < parts.length; i++) {
      const next = join(current, parts[i]);
      let info;
      try { info = await lstatPath(next); } catch (error) {
        if (error.code === "ENOENT") return; // дальше нечего раскрывать: откажет сама проверка файла
        throw error;
      }
      if (!info.isSymbolicLink()) { current = next; continue; }
      if (links >= MAX_LINKS) throw new Error("слишком много ссылок в пути");
      const target = String(await readlinkPath(next));
      if (isNetworkTarget(target)) throw new Error("путь ведёт по ссылке на сетевой ресурс");
      pending = join(resolve(dirname(next), target), ...parts.slice(i + 1));
      jumped = true;
      break;
    }
    if (!jumped) return;
  }
}

function sameResolvedPath(left, right) {
  const normalize = (value) => {
    const resolved = resolve(value);
    return foldDriveCase(resolved, process.platform);
  };
  return normalize(left) === normalize(right);
}

function sameFileIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameFileVersion(left, right) {
  return sameFileIdentity(left, right)
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}

function validateOpenedFile(info, maxBytes) {
  if (!info.isFile()) throw new Error("это не обычный файл");
  if (info.size <= 0n) throw new Error("файл пуст");
  if (info.size > BigInt(maxBytes)) throw new Error(`файл больше ${Math.floor(maxBytes / (1024 * 1024))} МБ`);
}

async function readExactly(handle, expectedSize) {
  const bytes = Buffer.allocUnsafe(expectedSize);
  let offset = 0;

  while (offset < expectedSize) {
    const { bytesRead } = await handle.read(bytes, offset, expectedSize - offset, offset);
    if (bytesRead === 0) {
      throw new Error("файл изменился во время чтения: ожидалось больше байт");
    }
    offset += bytesRead;
  }

  // Never consume more than the size accepted by fstat. One bounded probe is
  // enough to notice an append that raced with the snapshot.
  const probe = Buffer.allocUnsafe(1);
  const { bytesRead: extraBytes } = await handle.read(probe, 0, 1, expectedSize);
  if (extraBytes !== 0) throw new Error("файл вырос во время чтения");

  return bytes;
}

/**
 * Build a detached snapshot of one outbound file. The returned `bytes` are the
 * only bytes an uploader should use; reopening `canonicalPath` would reintroduce
 * the path-replacement race this module closes.
 *
 * The factory exists so tests can deterministically inject a filesystem race.
 * Production callers should use the exported `snapshotOutboundFile` instance.
 */
export function createOutboundFileSnapshotter({
  openFile = fsOpen,
  realpathFile = fsRealpath,
  statPath = fsStat,
  lstatPath = fsLstat,
  readlinkPath = fsReadlink,
} = {}) {
  return async function snapshotOutboundFileWithDependencies(requestedPath, {
    allowedRoots,
    maxBytes = MAX_OUTBOUND_FILE_BYTES,
  } = {}) {
    if (typeof requestedPath !== "string" || !requestedPath.trim()) {
      throw new Error("filePath обязателен");
    }
    if (!isAbsolute(requestedPath)) throw new Error("filePath должен быть абсолютным путём");
    if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
      throw new Error("не заданы разрешённые каталоги");
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new Error("maxBytes должен быть положительным целым числом");
    }

    const candidate = resolve(requestedPath);
    // Строка — папка, которую агент подменить не может. Папка, в чей путь он пишет,
    // задаётся как {base, path} (fixedRoot).
    const roots = allowedRoots.map((root) => {
      const spec = typeof root === "string" ? { base: root, path: root } : root;
      if (!spec || ![spec.base, spec.path].every((p) => typeof p === "string" && isAbsolute(p))) {
        throw new Error("каждый разрешённый каталог должен иметь абсолютный путь");
      }
      return { base: resolve(spec.base), path: resolve(spec.path) };
    });
    const lexicalRoots = roots.map((root) => root.path);
    const realRoot = async (root) => fixedRoot(root, await realpathFile(root.base));
    // До любого обращения к файловой системе по пути кандидата — проверка по тексту:
    // чужой путь (в том числе UNC \\сервер\... — обращение к нему отдало бы серверу
    // учётные данные Windows) не трогаем вовсе. Корни сравниваются в двух видах —
    // как заданы и настоящими (realpath): один и тот же каталог пишется по-разному
    // (короткое имя 8.3 вроде RUNNER~1 в TEMP против длинного, ссылка, junction), и
    // длинный путь внутри корня, заданного коротким, иначе получал бы ложный отказ.
    // Короткая форма кандидата при длинном корне по-прежнему отклоняется: распознать
    // её можно, только обратившись к пути. Решает всё равно проверка ниже — по
    // настоящим путям с обеих сторон.
    if (!lexicalRoots.some((root) => isPathInside(candidate, root))) {
      const realRoots = await Promise.all(roots.map((root) => realRoot(root).catch(() => null)));
      if (!realRoots.some((root) => root && isPathInside(candidate, root))) {
        throw new Error("путь вне разрешённого каталога отправки");
      }
    }

    const canonicalRoots = await Promise.all(roots.map(async (root) => {
      const canonicalRoot = await realRoot(root);
      const rootInfo = await statPath(canonicalRoot, { bigint: true });
      if (!rootInfo.isDirectory()) throw new Error("разрешённый корень не является каталогом");
      return canonicalRoot;
    }));

    await assertNoNetworkLinks(candidate, { lstatPath, readlinkPath });
    const canonicalBeforeOpen = await realpathFile(candidate);
    if (!canonicalRoots.some((root) => isPathInside(canonicalBeforeOpen, root))) {
      throw new Error("файл ведёт за пределы разрешённого каталога");
    }

    // NONBLOCK: именованный канал вместо файла (Linux, macOS) иначе повесил бы открытие.
    const handle = await openFile(candidate, readOpenFlags(process.platform));
    try {
      const openedBeforeRead = await handle.stat({ bigint: true });
      validateOpenedFile(openedBeforeRead, maxBytes);

      // Check the name after opening and bind it to the opened file identity.
      // If an attacker swaps a symlink/junction before open and swaps it back,
      // realpath alone is insufficient; dev+ino catches that ABA replacement.
      const canonicalAfterOpen = await realpathFile(candidate);
      if (!sameResolvedPath(canonicalBeforeOpen, canonicalAfterOpen)) {
        throw new Error("путь к файлу изменился во время открытия");
      }
      if (!canonicalRoots.some((root) => isPathInside(canonicalAfterOpen, root))) {
        throw new Error("файл ведёт за пределы разрешённого каталога");
      }
      const namedBeforeRead = await statPath(candidate, { bigint: true });
      if (!sameFileVersion(openedBeforeRead, namedBeforeRead)) {
        throw new Error("файл или его содержимое изменились после открытия");
      }

      const size = Number(openedBeforeRead.size);
      const bytes = await readExactly(handle, size);
      const openedAfterRead = await handle.stat({ bigint: true });
      if (!sameFileVersion(openedBeforeRead, openedAfterRead)) {
        throw new Error("файл изменился во время создания snapshot");
      }

      const canonicalAfterRead = await realpathFile(candidate);
      const namedAfterRead = await statPath(candidate, { bigint: true });
      if (!sameResolvedPath(canonicalBeforeOpen, canonicalAfterRead)
        || !canonicalRoots.some((root) => isPathInside(canonicalAfterRead, root))
        || !sameFileVersion(openedAfterRead, namedAfterRead)) {
        throw new Error("путь или файл были подменены во время создания snapshot");
      }

      return Object.freeze({
        canonicalPath: canonicalAfterRead,
        fileName: basename(candidate),
        size,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes,
      });
    } finally {
      await handle.close();
    }
  };
}

export const snapshotOutboundFile = createOutboundFileSnapshotter();
