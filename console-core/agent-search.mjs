// Какие процессы Windows — чьи агенты: сеансы Claude и роутер чатов, мост Codex, мост секретаря
// (docs/АРХИТЕКТУРА.md, «Поиск агентов по снимку процессов»). Чистые функции над указателями снимка
// (indexSnapshot; у службы — index таблицы platform/process-table.mjs). То же у PowerShell —
// panel/agent-instance.ps1 и Get-ClaudeAgentInfo в panel/supervisor-agent-state.ps1; один вход у
// обеих сторон — tests/fixtures/supervisor-parity/agent-search.json.
//
// Проход по снимку один на всех агентов: он раскладывает процессы по агентам, ответ об агенте — уже
// по ключу. Командную строку читает platform/command-line.mjs: решают скрипт и его слова, а не
// путь где-то в строке (в ней бывает текст роли). Родитель — с учётом времени запуска (parentIn).
//
// Лаунчер, поданный иначе (powershell -Command, из уже открытого окна, относительным путём), по строке
// не узнаётся, а перевод часов назад между запуском лаунчера и агента разрывает родство по времени. Тогда
// решает замок экземпляра: его держатель записал свой номер и время запуска в instance.json каталога
// агента (holder), и процесс агента — его ребёнок. К этому прибегают, только когда иначе не нашлось
// никого: у настоящего держателя свой ребёнок с верным временем находится первым.

import { readFileSync, statSync } from "node:fs";
import { join, win32 } from "node:path";

import { holderScript, launcherScript, REPO } from "./agent-launchers.mjs";
import { readJsonOrDefault } from "./fsutil.mjs";
import { launchOf, slashed } from "./platform/command-line.mjs";
import { parentIn } from "./reap-targets.mjs";

/** Сколько слов за скриптом читать: параметр агента у лаунчеров — первый, текста роли за ним нет. */
const LAUNCH_ARGS = 16;
/** Над лаунчером ищется окно терминала или держатель консоли, над плагином — его claude.exe. */
const WINDOW_DEPTH = 4;
const PLUGIN_DEPTH = 6;
/** Файл с номером пишет сам процесс: созданный позже записи (с запасом на время файла) — другой. */
const PID_FILE_SLACK_MS = 2_000;
/** Время запуска держателя в файле и в снимке — одно и то же, с разной точностью. */
const HOLDER_SLACK_MS = 1_000;

const lower = (text) => String(text ?? "").toLowerCase();
/** Путь без «.» и «..»; относительный остаётся относительным: рабочая папка чужого процесса неизвестна. */
const plain = (path) => { const text = String(path ?? ""); return text && slashed(win32.normalize(text)); };
/** Ключ пути: Windows не различает регистр и вид косых. */
const pathKey = (path) => lower(plain(path));
const isPowerShell = (name) => /^(powershell|pwsh)\.exe$/.test(name);

/** Файл с номером процесса → { pid, writtenAt }; нет, не прочёлся или не номер — null. */
export function readPidFile(path) {
  try {
    const text = readFileSync(path, "utf8").trim();
    const pid = /^\d+$/.test(text) ? Number(text) : 0;
    return Number.isSafeInteger(pid) && pid > 0 ? { pid, writtenAt: statSync(path).mtimeMs } : null;
  } catch { return null; }
}

/** Держатель замка экземпляра из instance.json каталога агента → { pid, created }; нет или негоден — null. */
export function readHolder(stateDir) {
  const saved = readJsonOrDefault(join(stateDir, "instance.json"));
  const created = Date.parse(saved?.started);
  return Number.isSafeInteger(saved?.pid) && saved.pid > 0 && Number.isFinite(created) ? { pid: saved.pid, created } : null;
}

/** Значение параметра лаунчера (-AgentId, -AgentDir) среди слов за скриптом или "". */
function parameter(args, name) {
  const at = args.findIndex((word) => lower(word) === name);
  return at < 0 ? "" : args[at + 1] ?? "";
}

/**
 * Поиск агентов по одному снимку. index — indexSnapshot(rows); root — папка панели.
 * Факты об агенте (номера из файлов, id, каталог) передаёт вызывающий: диск здесь не читается.
 * Во всех ответах process и launcher — строки снимка; launcher — окно PowerShell лаунчера или null.
 * holder — readHolder, и только пока замок занят (win-mutex.mjs, agentHeld): в файле остаётся и тот,
 * кто замок уже отпустил.
 */
export function createAgentSearch({ byPid, children }, { root = REPO } = {}) {
  const claudeLauncher = pathKey(launcherScript("claude", root));
  const holder = pathKey(holderScript(root));
  const claude = new Map(); // «id:<id>» или «script:<прежний лаунчер>» → сеансы
  const secretaries = new Map(); // каталог → мосты
  const codex = new Map(); // «id:<id>» или «dir:<каталог>» → мосты
  const bridges = new Map(); // номер → { process, launcher, dir }
  const kinds = new Map(); // номер claude.exe или роутера → роутер ли это
  const launches = new Map(); // номер лаунчера → что он запускает: под одним бывает несколько процессов

  const byNumber = (a, b) => a.process.pid - b.process.pid;
  const put = (map, key, value) => { if (map.has(key)) map.get(key).push(value); else map.set(key, [value]); };
  function launchedBy(row) {
    if (!launches.has(row.pid)) {
      const { script, args } = launchOf(row.command, LAUNCH_ARGS);
      launches.set(row.pid, { script: pathKey(script), id: lower(parameter(args, "-agentid")), dir: pathKey(parameter(args, "-agentdir")) });
    }
    return launches.get(row.pid);
  }
  /** Лаунчер процесса: его прямой родитель — PowerShell со скриптом. */
  function launcherOf(row) {
    const parent = parentIn(byPid, row);
    return parent && isPowerShell(lower(parent.name)) && launchedBy(parent).script ? parent : null;
  }
  /** Держатель замка — тот самый процесс, а не получивший его номер. */
  function holderRow(holder) {
    const row = holder ? byPid.get(holder.pid) : null;
    return row && isPowerShell(lower(row.name)) && Math.abs(row.created - holder.created) <= HOLDER_SLACK_MS ? row : null;
  }
  /** Дети держателя замка — по номеру родителя, без времени; pick(ребёнок) — что о нём известно или undefined. */
  const heldBy = (launcher, pick) => (launcher ? children.get(launcher.pid) ?? [] : []).map(pick).filter(Boolean);
  /** Мост для ответа; лаунчер, не узнанный по времени, — держатель замка. */
  const bridgeAnswer = ({ process, launcher }, held) => ({ process, launcher: launcher ?? (held && process.ppid === held.pid ? held : null) });
  function addClaude(row, router) {
    kinds.set(row.pid, router);
    const launcher = launcherOf(row);
    if (!launcher || !/^powershell\.exe$/.test(lower(launcher.name))) return;
    const { script, id } = launchedBy(launcher);
    put(claude, script === claudeLauncher ? `id:${id}` : `script:${script}`, { process: row, launcher, router });
  }
  function addBridge(row, dir) {
    const launcher = launcherOf(row);
    const bridge = { process: row, launcher, dir: pathKey(dir) };
    bridges.set(row.pid, bridge);
    if (bridge.dir) put(secretaries, bridge.dir, bridge);
    if (!launcher) return;
    const launch = launchedBy(launcher);
    if (launch.dir) put(codex, `dir:${launch.dir}`, bridge);
    if (launch.id && `/${launch.script}`.endsWith("/agents/codex/launch.ps1")) put(codex, `id:${launch.id}`, bridge);
  }

  for (const row of byPid.values()) {
    const name = lower(row.name);
    if (name === "claude.exe") addClaude(row, false);
    else if (name === "node.exe") {
      const { script, args: [first = ""] } = launchOf(row.command, 1);
      const path = `/${pathKey(script)}`;
      if (path.endsWith("/claude-router/router.mjs")) addClaude(row, true);
      else if (path.endsWith("/bridge.mjs")) addBridge(row, first);
    }
  }

  /** Процесс из файла номера: жив, нужного вида и создан не позже записи файла. */
  function recorded(file, isKind) {
    const row = file ? byPid.get(file.pid) : null;
    return row && isKind(lower(row.name)) && !(row.created > file.writtenAt + PID_FILE_SLACK_MS) ? row : null;
  }
  /** Первый предок, о котором match вернул не null, не дальше depth. */
  function above(row, depth, match) {
    for (let up = parentIn(byPid, row), left = depth; up && left > 0; up = parentIn(byPid, up), left--) {
      const found = match(up);
      if (found !== null) return found;
    }
    return null;
  }
  /** Где окно лаунчера: вкладка Windows Terminal, консоль Liver (для панели — тоже вкладка) или своё окно. */
  function windowOf(launcher) {
    const place = above(launcher, WINDOW_DEPTH, (up) => (lower(up.name) === "windowsterminal.exe" ? "tab" : pathKey(launchOf(up.command, 0).script) === holder ? "liver" : null));
    return { inTab: place !== null, inLiver: place === "liver" };
  }

  return {
    /**
     * Сеансы Claude. id — агент, dir — его каталог, plugin — bot.pid (readPidFile), routerPid —
     * номер из свежего статуса роутера чатов. channel — слышит ли агент Telegram: плагин из bot.pid —
     * под его сеансом, роутер — сам пишет статус. Больше одного сеанса — дубли.
     */
    claude({ id, dir, plugin = null, routerPid = 0, holder: lock = null }) {
      const legacy = [`${pathKey(root)}/agents/claude/${lower(id)}/launch.ps1`, `${pathKey(dir)}/launch.ps1`];
      const known = [`id:${lower(id)}`, ...new Set(legacy.map((script) => `script:${script}`))].flatMap((key) => claude.get(key) ?? []);
      const held = known.length ? null : holderRow(lock);
      const sessions = [...known, ...heldBy(held, (row) => kinds.has(row.pid) && { process: row, launcher: held, router: kinds.get(row.pid) })]
        .sort(byNumber).map((session) => ({ ...session, ...windowOf(session.launcher) }));
      const router = sessions.find((session) => session.router);
      const bot = router ? null : recorded(plugin, (name) => name === "bun.exe");
      const owner = bot && above(bot, PLUGIN_DEPTH, (up) => (lower(up.name) === "claude.exe" ? up.pid : null));
      const holding = router ?? sessions.find((session) => session.process.pid === owner);
      return {
        sessions,
        primary: holding ?? sessions[0] ?? null,
        duplicates: Math.max(0, sessions.length - 1),
        channel: router ? router.process.pid === routerPid : Boolean(holding),
      };
    },
    /** Мост Codex: записавший state/bridge.pid (bridge — readPidFile) или поднятый лаунчером этого агента. Нет — null. */
    codex({ id, dir, bridge = null, holder: lock = null }) {
      const own = recorded(bridge, (name) => name === "node.exe");
      const held = holderRow(lock);
      const found = (own && bridges.get(own.pid)) ?? [...codex.get(`dir:${pathKey(dir)}`) ?? [], ...codex.get(`id:${lower(id)}`) ?? []].sort(byNumber)[0]
        ?? heldBy(held, (row) => bridges.get(row.pid)).sort(byNumber)[0];
      return found ? bridgeAnswer(found, held) : null;
    },
    /**
     * Мосты секретаря с этим каталогом. primary — записанный в bridge.pid (прежние лаунчеры писали
     * туда свой номер — тогда мост под ним), иначе первый; copies — все: больше одного — дубль.
     */
    secretary({ dir, bridge = null, holder: lock = null }) {
      const held = holderRow(lock);
      const known = secretaries.get(pathKey(dir)) ?? [];
      const copies = [...known.length ? known : heldBy(held, (row) => bridges.get(row.pid))].sort(byNumber).map((copy) => bridgeAnswer(copy, held));
      const own = recorded(bridge, (name) => name === "node.exe" || isPowerShell(name));
      const primary = own && (copies.find((copy) => copy.process === own) ?? copies.find((copy) => parentIn(byPid, copy.process) === own));
      return { primary: primary ?? copies[0] ?? null, copies };
    },
    /** Лаунчер, который держит замок агента (строка снимка), или null: процесс агента не нашёлся, а замок занят. */
    holder: holderRow,
  };
}
