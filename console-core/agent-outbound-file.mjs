// Откуда агент отправляет файл в Telegram — одно правило для роутера чатов Claude (reply,
// make_pdf) и моста Codex (TelegramFileReply, TelegramAlbumReply, MakePdf, файлы финального
// ответа). Раскладку папок называет вызывающий, правило проверки — здесь:
// - файл читается неизменяемым снимком по настоящему пути (outbound-file-snapshot.mjs) и
//   только из разрешённых корней: своих папок (own) и прочих (roots);
// - служебные каталоги агента и панели (forbidden) закрыты, даже если лежат внутри
//   разрешённого корня; свои папки — исключение;
// - файлы-секреты (ключи, пароли, токены) закрыты по имени и названного, и настоящего пути.
//
// Плагин Telegram Claude (общий режим) проверяет файлы сам: это чужой код
// (console-core/plugin-reply-patch.mjs).

import { realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import { fixedRoot, isPathInside, snapshotOutboundFile } from "./outbound-file-snapshot.mjs";

// Файлы-секреты: ключи, пароли, токены. Один список на оба пути — запреты Read сессии Claude
// ограниченного чата (claude-router/session-runner.mjs) и файлы, которые отправляют роутер и
// мост (аудит 03.12.2026: запрет Read на них не действовал, и «приложи .env» уходило вложением).
export const SECRET_FILE_NAMES = [".env", ".env.*", "*.pem", "*.key", "*.p12", "*.pfx", "*.kdbx", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
  ".netrc", ".npmrc", ".pypirc", ".git-credentials", "credentials.json", "service-account*.json"];
export const SECRET_DIRS = [".ssh", ".aws", ".gnupg", ".docker", ".kube"];
const globRe = (glob) => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i");
const SECRET_NAME_RES = SECRET_FILE_NAMES.map(globRe);

/** Похож ли путь на файл-секрет (по имени файла или папке вроде .ssh). */
export function isSecretPath(path) {
  const parts = String(path).split(/[\\/]+/).filter(Boolean);
  const name = parts.at(-1) ?? "";
  return SECRET_NAME_RES.some((re) => re.test(name)) || parts.slice(0, -1).some((dir) => SECRET_DIRS.includes(dir.toLowerCase()));
}

// Где закрыты секреты: из своих папок мост Codex отправляет то, что агент сознательно туда
// скопировал; ограниченному чату Claude они закрыты везде; личке владельца — нет.
export const SECRETS = Object.freeze({ outsideOwn: "outside-own", everywhere: "everywhere", off: "off" });
const SECRET_HINT = {
  [SECRETS.outsideOwn]: "скопируй его в outbox, если его правда нужно отправить",
  [SECRETS.everywhere]: "в этом чате его не отправить",
};

// Настоящий путь — той же функцией, что у снимка (fs.promises.realpath): пути одного вида.
const realOf = async (path) => { try { return resolve(await realpath(path)); } catch { return resolve(path); } };

/**
 * Снимок исходящего файла агента { bytes, fileName, canonicalPath, … } или отказ исключением.
 * own — свои папки {base, path}: агент в них пишет, поэтому основа (base) — каталог, в который
 * он не пишет (fixedRoot); roots — прочие разрешённые корни (строки); forbidden — служебные
 * каталоги; secrets — значение SECRETS; relativeTo — папка для относительного пути (иначе
 * относительный путь — отказ снимка); maxBytes — предел размера (по умолчанию — снимка).
 */
export async function snapshotAgentFile(requestedPath, {
  own = [], roots = [], forbidden = [], secrets = SECRETS.outsideOwn, relativeTo = null, maxBytes,
  snapshot = snapshotOutboundFile,
} = {}) {
  if (!Object.values(SECRETS).includes(secrets)) throw new Error(`неизвестное правило секретов: ${secrets}`);
  const named = relativeTo && typeof requestedPath === "string" && requestedPath && !isAbsolute(requestedPath)
    ? resolve(join(relativeTo, requestedPath))
    : requestedPath;
  const snap = await snapshot(named, { allowedRoots: [...own, ...roots], ...(maxBytes ? { maxBytes } : {}) });
  const real = snap.canonicalPath;
  // Своя папка — без раскрытия ссылок в её пути: основа раскрыта, хвост — как назван.
  const ownReal = await Promise.all(own.map(async (root) => fixedRoot(root, await realOf(root.base))));
  const inOwn = ownReal.some((dir) => isPathInside(real, dir));
  if (!inOwn) {
    const closed = await Promise.all(forbidden.filter(Boolean).map(realOf));
    if (closed.some((dir) => isPathInside(real, dir))) {
      throw new Error("отказ: файл из служебного каталога агента, панели или другого чата");
    }
  }
  const checkSecret = secrets === SECRETS.everywhere || (secrets === SECRETS.outsideOwn && !inOwn);
  if (checkSecret && (isSecretPath(real) || isSecretPath(resolve(String(named))))) {
    throw new Error(`отказ: файл похож на секрет (ключ, пароль, токен) — ${SECRET_HINT[secrets]}`);
  }
  return snap;
}
