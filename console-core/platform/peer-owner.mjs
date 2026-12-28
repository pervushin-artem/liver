// Чей процесс на другом конце локального TCP-подключения.
//
// Ссылка входа в панель попадает в аргументы браузера. На Linux и macOS аргументы видны
// всем пользователям компьютера, и чужой мог бы открыть ссылку первым (F3, 01.12.2026).
// Поэтому вход принимается только от процесса того же пользователя. Подделать это нельзя:
// владельца подключения сообщает ядро. На Windows аргументы чужих процессов без прав
// администратора не видны, и проверки нет.
//
// Не удалось узнать — «нет»: вход закрыт, а не открыт.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { endianness } from "node:os";
import { promisify } from "node:util";

import "./exec-search.mjs"; // не искать программы в текущей папке

const run = promisify(execFile);
const LOOPBACK = "127.0.0.1";
const hexPort = (port) => Number(port).toString(16).toUpperCase().padStart(4, "0");

/** Адреса 127.0.0.1 в записи ядра: /proc/net/tcp и tcp6 (IPv4 внутри IPv6-сокета). */
function loopbackHex(order) {
  const word = (big, little) => (order === "LE" ? little : big);
  const v4 = word("7F000001", "0100007F");
  return [v4, `0000000000000000${word("0000FFFF", "FFFF0000")}${v4}`];
}

/** uid владельца подключения clientPort → serverPort по тексту /proc/net/tcp или tcp6; нет такого — null. */
export function ownerFromProc(text, { clientPort, serverPort, order = endianness() }) {
  for (const address of loopbackHex(order)) {
    for (const line of String(text).split("\n")) {
      // sl local rem st tx:rx tr:when retrnsmt uid …
      const [, local, remote, state, , , , uid] = line.trim().split(/\s+/);
      if (local === `${address}:${hexPort(clientPort)}` && remote === `${address}:${hexPort(serverPort)}` && state === "01" && /^\d+$/.test(uid ?? "")) {
        return Number(uid);
      }
    }
  }
  return null;
}

/**
 * Есть ли подключение в выводе `lsof -Fn` по своим процессам. Направление обязательно:
 * обратное подключение (serverPort → clientPort) — это сам сервер панели, оно есть всегда.
 */
export function listedByLsof(text, { clientPort, serverPort }) {
  return String(text).split("\n").some((line) => line.trim() === `n${LOOPBACK}:${clientPort}->${LOOPBACK}:${serverPort}`);
}

/** Подключение открыл процесс этого же пользователя? */
export async function peerIsSameUser({ clientPort, serverPort, platform = process.platform, uid = process.getuid?.() }) {
  if (platform === "win32") return true;
  if (![clientPort, serverPort].every((p) => Number.isInteger(p) && p > 0 && p < 65536) || !Number.isInteger(uid)) return false;
  if (platform === "linux") {
    for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
      const text = await readFile(file, "utf8").catch(() => ""); // без IPv6 второго файла нет
      const owner = ownerFromProc(text, { clientPort, serverPort });
      if (owner !== null) return owner === uid;
    }
    return false;
  }
  if (platform === "darwin") {
    try {
      const { stdout } = await run("/usr/sbin/lsof", ["-nP", "-a", "-u", String(uid), `-iTCP:${clientPort}`, "-sTCP:ESTABLISHED", "-Fn"], { windowsHide: true, timeout: 5000 });
      return listedByLsof(stdout, { clientPort, serverPort });
    } catch { return false; } // код 1 — таких подключений нет
  }
  return false;
}
