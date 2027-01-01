#!/usr/bin/env node
// Второй фактор для доступа к агентам — консольные команды владельца.
//
//   node console-core/guard-cli.mjs enroll [--owner <telegram id>] [--account <имя>]
//   node console-core/guard-cli.mjs enroll --reset --code <текущий код>
//   node console-core/guard-cli.mjs status [--json]
//   node console-core/guard-cli.mjs snapshot [--dry-run] [--code <код>]
//   node console-core/guard-cli.mjs approve <агент> [--code <код>]
//   node console-core/guard-cli.mjs grant <агент> (--user|--remove-user|--group|--remove-group) <id> --code <код>
//   node console-core/guard-cli.mjs revert <агент>
//   node console-core/guard-cli.mjs verify [--code <код>]
//   node console-core/guard-cli.mjs registry show [<проект>] [--json]
//   node console-core/guard-cli.mjs registry project <проект> [--name <имя>] [--workdir <папка> [--move]] [--isolated on|off] [--code <код>]
//   node console-core/guard-cli.mjs registry agent <агент> [--name <имя>] [--role <кратко>] [--prompt-file <файл>] [--code <код>]
//   node console-core/guard-cli.mjs enforce --kind <claude|claude-chats|codex|codex-registry|secretary> (--id <id> | --dir <каталог>) [--dry-run] [--json]
//
// <агент> — id, а при совпадении имён у разных видов — «вид:id» (claude:seo).
// Код без --code спрашивается в консоли. `enforce` зовут лаунчеры перед стартом.
// Агенту на слабой модели (движок с trust "weak") — только status и registry show
// (console-core/caller.mjs): остальное он мог бы исполнить по внедрённой инструкции.
// Подробно — docs/БЕЗОПАСНОСТЬ.md, раздел «Кто может командовать агентом».
//
// Язык вывода — язык панели (settings.json; пока не выбран — английский): команды
// набирает владелец. Не переводятся: решение enforce (его читает лаунчер, тексты —
// из guard.mjs, по-русски) и JSON (--json читает консольная панель).

import { basename, resolve } from "node:path";
import { createInterface } from "node:readline/promises";

import {
  accessStatus, approvalStore, approvalTarget, approveAccess, beginEnrollment, changeManyWithCode, codeProblem, confirmEnrollment, enforceAtLaunch,
  listGuardedAgents, readTotpConfig, resolveAgentRef, revertAccess, setReach, snapshotAll, verifyCode,
} from "./guard.mjs";
import { checkAccessForEngine, withAllowedUser, withoutAllowedUser, withGroup, withoutGroup } from "./access.mjs";
import { loadConfig } from "./config.mjs";
import { guardKindOf, isEngine } from "./engines.mjs";
import { editAgent, editProject, editsWithoutCode, registryView } from "./registry-edit.mjs";
import { securePrivateRoots } from "./private-dirs.mjs";
import { refuseWeakCaller } from "./caller.mjs";
import { TextError, messageOf, panelTranslator, translator } from "./i18n.mjs";

const t = panelTranslator(process.env);

const args = process.argv.slice(2);
const command = args[0] ?? "help";
const flag = (name) => args.includes(name);
const option = (name) => { const i = args.indexOf(name); return i > 0 ? args[i + 1] ?? "" : ""; };
// Изменения доступа в том порядке, в каком они в команде: [[флаг, значение], …].
const GRANT_OPS = ["--user", "--remove-user", "--group", "--remove-group"];
const grantOps = () => args.flatMap((arg, i) => (i > 0 && GRANT_OPS.includes(arg) ? [[arg, args[i + 1] ?? ""]] : []));
const VALUED = new Set(["--user", "--remove-user", "--group", "--remove-group", "--code", "--owner", "--account", "--confirm", "--kind", "--id", "--dir",
  "--name", "--workdir", "--role", "--prompt-file", "--isolated"]);
const positionals = (() => {
  const out = [];
  for (let i = 1; i < args.length; i++) {
    if (VALUED.has(args[i])) { i++; continue; }
    if (!args[i].startsWith("--")) out.push(args[i]);
  }
  return out;
})();
const positional = positionals[0] ?? "";
/** Значение флага, если он есть (пустая строка — тоже значение), иначе undefined. */
const given = (name) => (args.includes(name) ? option(name) : undefined);

/** JSON только ASCII: Windows PowerShell 5.1 читает вывод node в кодировке консоли. */
function printJson(value) {
  process.stdout.write(`${JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`);
}

async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await rl.question(question)).trim(); } finally { rl.close(); }
}

async function code() {
  return option("--code") || ask(t("cli.guard.ask_code"));
}

/**
 * Подсказка. Синтаксис команд — буквально (по нему tests/test-docs.mjs сверяет список
 * команд), описания и имена параметров — из словаря. Табуляция отделяет описание:
 * колонка выравнивается по самой длинной команде.
 */
function usage() {
  const name = `<${t("cli.guard.arg.name")}>`;
  const theCode = `<${t("cli.guard.arg.code")}>`;
  const currentCode = `<${t("cli.guard.arg.current_code")}>`;
  const agent = `<${t("cli.guard.arg.agent")}>`;
  const dir = `<${t("cli.guard.arg.dir")}>`;
  const USAGE = `${t("cli.guard.usage.title")}

  enroll [--owner <telegram id>] [--account ${name}]\t${t("cli.guard.usage.enroll")}
  enroll --reset --code ${currentCode} [--owner <id>]\t${t("cli.guard.usage.enroll_reset")}
  status [--json]\t${t("cli.guard.usage.status")}
  snapshot [--dry-run] [--code ${theCode}]\t${t("cli.guard.usage.snapshot")}
  approve ${agent} [--code ${theCode}]\t${t("cli.guard.usage.approve")}
  grant ${agent}[,${agent}…] --user <id> [--remove-group <id> …] --code ${theCode}\t${t("cli.guard.usage.grant")}
  reach ${agent}[,${agent}…] computer|project [--code ${theCode}]\t${t("cli.guard.usage.reach")}
  revert ${agent}\t${t("cli.guard.usage.revert")}
  verify [--code ${theCode}]\t${t("cli.guard.usage.verify")}
  registry show [<${t("cli.guard.arg.project")}>] [--json]\t${t("cli.guard.usage.registry_show")}
  registry project <${t("cli.guard.arg.project")}> [--name ${name}] [--workdir ${dir} [--move]] [--isolated on|off] [--code ${theCode}]\t${t("cli.guard.usage.registry_project")}
  registry agent ${agent} [--name ${name}] [--role <${t("cli.guard.arg.role")}>] [--prompt-file <${t("cli.guard.arg.file")}>] [--code ${theCode}]\t${t("cli.guard.usage.registry_agent")}
  enforce --kind <claude|claude-chats|codex|codex-registry|secretary> (--id <id> | --dir ${dir}) [--dry-run] [--json]
\t${t("cli.guard.usage.enforce")}

${t("cli.guard.usage.footer")}`;
  const lines = USAGE.split("\n");
  const width = Math.max(...lines.filter((l) => l.includes("\t")).map((l) => l.indexOf("\t"))) + 1;
  // Не меньше двух пробелов перед описанием.
  return lines.map((l) => l.replace(/^([^\t]*)\t/, (_, head) => head.padEnd(Math.max(width, head.length + 2)))).join("\n");
}

function stateText(state) {
  const texts = {
    off: t("cli.guard.state.off"),
    approved: t("cli.guard.state.approved"),
    narrowed: t("cli.guard.state.narrowed"),
    drift: t("cli.guard.state.drift"),
    unapproved: t("cli.guard.state.unapproved"),
    empty: t("cli.guard.state.empty"),
    tampered: t("cli.guard.state.tampered"),
    error: t("cli.guard.state.error"),
  };
  return texts[state] ?? state;
}

const row = (ref, text) => t("cli.guard.row", { ref, text });

/** Что можно агенту на слабой модели (caller.mjs): только показ. Остальное меняет доступы,
 *  реестр или 2FA, а verify тратит попытки кода владельца. */
const WEAK_ALLOWED = new Set(["help", "--help", "status"]);

async function main() {
  if (!WEAK_ALLOWED.has(command) && !(command === "registry" && positionals[0] === "show")) refuseWeakCaller(`guard-cli ${command}`);
  securePrivateRoots();
  switch (command) {
    case "enroll": {
      const started = beginEnrollment(process.env, {
        ownerUserId: option("--owner") || readTotpConfig()?.ownerUserId || "",
        account: option("--account") || "owner",
        currentCode: flag("--reset") ? await code() : "",
      });
      console.log(t("cli.guard.enroll.add_key"));
      console.log(t("cli.guard.enroll.secret", { secret: started.secret.replace(/(.{4})/g, "$1 ").trim() }));
      console.log(t("cli.guard.enroll.uri", { uri: started.uri }));
      console.log(t("cli.guard.enroll.keep_secret"));
      const confirm = option("--confirm") || await ask(t("cli.guard.enroll.ask_confirm"));
      confirmEnrollment(process.env, confirm);
      console.log(t("cli.guard.enroll.done"));
      if (!readTotpConfig()?.ownerUserId) console.log(t("cli.guard.enroll.no_owner"));
      return 0;
    }
    case "verify": {
      const result = verifyCode(process.env, await code());
      console.log(result.ok ? t("cli.guard.verify.ok") : codeProblem(result, t));
      return result.ok ? 0 : 1;
    }
    case "status": {
      // JSON читает консольная панель: тексты в нём — по-русски, как отдаёт ядро.
      const store = approvalStore();
      if (flag("--json")) { printJson({ enrolled: store.enrolled(), agents: listGuardedAgents().map(({ kind, id, rowKind }) => ({ ...accessStatus(kind, id, { store }), rowKind })) }); return 0; }
      const rows = listGuardedAgents().map(({ kind, id }) => accessStatus(kind, id, { t, store }));
      console.log(store.enrolled() ? t("cli.guard.status.enrolled") : t("cli.guard.status.not_enrolled"));
      for (const item of rows) {
        const ref = `${item.kind}:${item.id}`;
        console.log(row(ref, stateText(item.state)));
        for (const line of item.changes ?? []) if (item.state !== "approved") console.log(`    ${line}`);
        if (item.error) console.log(`    ${item.error}`);
        if (item.pending) {
          console.log(`    ${t("cli.guard.status.pending", { at: item.pending.detectedAt, ref })}`);
          for (const line of item.pending.changes ?? []) console.log(`      ${line}`);
        }
      }
      return 0;
    }
    case "snapshot": {
      const dryRun = flag("--dry-run");
      const preview = snapshotAll({ dryRun: true, t });
      for (const item of preview) {
        const what = item.action === "unchanged" ? t("cli.guard.snapshot.unchanged")
          : item.action === "approve" ? t("cli.guard.snapshot.approve")
            : t("cli.guard.snapshot.error", { error: item.error });
        console.log(row(`${item.kind}:${item.id}`, what));
        if (item.action === "approve") console.log(`    ${JSON.stringify(item.projection)}`);
      }
      if (dryRun) { console.log(t("cli.guard.snapshot.dry_run")); return 0; }
      if (!preview.some((p) => p.action === "approve")) { console.log(t("cli.guard.snapshot.nothing")); return 0; }
      // Одобряется ровно показанное, а не то, что окажется в файлах после ввода кода.
      snapshotAll({ code: await code(), expect: preview, t });
      console.log(t("cli.guard.snapshot.done"));
      return 0;
    }
    case "approve": {
      const ref = resolveAgentRef(positional);
      const target = approvalTarget(ref.kind, ref.id, { t });
      const changes = target?.changes ?? [];
      console.log(t("cli.guard.approve.head", { ref: `${ref.kind}:${ref.id}` }));
      for (const line of changes.length ? changes : [t("cli.guard.approve.no_changes")]) console.log(`    ${line}`);
      approveAccess(ref.kind, ref.id, await code(), { expect: target?.hash });
      console.log(t("cli.guard.approve.done"));
      return 0;
    }
    case "grant": {
      // Изменение и одобрение одной командой: владелец поручает его своему агенту из
      // лички и присылает код (docs/БЕЗОПАСНОСТЬ.md, «Владелец не за компьютером»).
      // Код проверяется до записи (changeAccessWithCode). Вывод агент только пересказывает владельцу (успех — по коду выхода), поэтому он тоже на
      // языке панели.
      // Несколько агентов — через запятую, несколько изменений — повтором флагов: всё одним
      // кодом. Владелец не за компьютером, и код на каждое изменение — лишняя минута.
      const registry = loadConfig()?.agents ?? [];
      const agents = [...new Set(positional.split(",").map((name) => name.trim().replace(/^[a-z-]+:/, "")).filter(Boolean))].map((id) => {
        const agent = registry.find((a) => a.id === id);
        if (!agent) throw new TextError("cli.guard.grant.no_agent", { agent: id });
        return agent;
      });
      if (!agents.length) throw new TextError("cli.guard.grant.no_agent", { agent: positional });
      const FN = { "--user": withAllowedUser, "--remove-user": withoutAllowedUser, "--group": withGroup, "--remove-group": withoutGroup };
      const ops = grantOps();
      if (!ops.length) throw new TextError("cli.guard.grant.no_op");
      for (const [name, value] of ops) if (!/^-?\d{1,20}$/.test(value)) throw new TextError("cli.guard.grant.bad_id", { flag: name });
      // Агенты движка, которого эта версия не знает, этой версией не охраняются — их пропускаем.
      const refs = agents.filter((agent) => isEngine(agent.engine)).map((agent) => ({ agent, kind: guardKindOf(agent.engine) }));
      changeManyWithCode(refs.map(({ agent, kind }) => ({
        kind, id: agent.id,
        transform: (access) => {
          const next = ops.reduce((current, [name, value]) => FN[name](current, value), access);
          checkAccessForEngine(agent.engine, next);
          return next;
        },
      })), await code());
      for (const { agent, kind } of refs) {
        console.log(t("cli.guard.grant.done", { ref: `${kind}:${agent.id}`, changes: ops.map((op) => op.join(" ")).join(", ") }));
      }
      return 0;
    }
    case "reach": {
      // Уровень доступа: computer — весь компьютер (кодом владельца), project — только свой
      // проект (без кода: сужение никому ничего не даёт). Подействует со следующего запуска.
      const registry = loadConfig()?.agents ?? [];
      const level = args.find((arg, i) => i > 0 && (arg === "computer" || arg === "project")) ?? "";
      const ids = [...new Set(positional.split(",").map((name) => name.trim().replace(/^[a-z-]+:/, "")).filter(Boolean))];
      for (const id of ids) if (!registry.some((a) => a.id === id)) throw new TextError("cli.guard.grant.no_agent", { agent: id });
      if (!ids.length) throw new TextError("cli.guard.grant.no_agent", { agent: positional });
      setReach(ids, level, level === "computer" ? await code() : "");
      for (const id of ids) console.log(t(level === "computer" ? "cli.guard.reach.computer" : "cli.guard.reach.project", { id }));
      return 0;
    }
    case "registry": {
      // Правка реестра панели (registry-edit.mjs): агент с уровнем «весь компьютер» — без
      // кода, остальные — кодом владельца. Показ — без кода, но только то, что агенту
      // открыто: свой проект или, с «весь компьютер», все.
      const sub = positionals[0] ?? "";
      const editCode = async () => option("--code") || (editsWithoutCode() ? "" : await code());
      const target = positionals[1] ?? "";
      if (sub === "show") {
        const view = registryView({ project: target });
        if (flag("--json")) { printJson(view); return 0; }
        for (const project of view) {
          console.log(t("cli.guard.registry.project", { id: project.id, name: project.name, dir: project.workDir }));
          if (project.dataDir) console.log(`  ${t("cli.guard.registry.data_dir", { dir: project.dataDir })}`);
          for (const agent of project.agents) {
            console.log(`  ${t("cli.guard.registry.agent", {
              id: agent.id, name: agent.name, engine: agent.engine, model: agent.model,
              state: agent.enabled ? t("cli.guard.registry.enabled") : t("cli.guard.registry.disabled"),
            })}`);
            if (agent.role) console.log(`    ${t("cli.guard.registry.role", { role: agent.role })}`);
            if (agent.mode) console.log(`    ${t("cli.guard.registry.mode", { mode: agent.mode })}`);
            if (target) {
              console.log(`    ${t("cli.guard.registry.prompt")}`);
              for (const line of (agent.prompt || t("cli.guard.registry.no_prompt")).trimEnd().split("\n")) console.log(`      ${line}`);
            }
          }
        }
        if (!view.length) console.log(t("cli.guard.registry.nothing"));
        return 0;
      }
      if (sub === "project") {
        if (flag("--move") && given("--workdir") === undefined) throw new TextError("cli.guard.registry.move_needs_workdir");
        const isolatedFlag = given("--isolated");
        if (isolatedFlag !== undefined && !["on", "off"].includes(isolatedFlag)) throw new TextError("cli.guard.registry.isolated_value", { value: isolatedFlag });
        const isolated = isolatedFlag === undefined ? undefined : isolatedFlag === "on";
        // Только включить изоляцию — сужение, кода не спрашиваем.
        const narrowing = isolated === true && given("--name") === undefined && given("--workdir") === undefined;
        const result = editProject(target, { name: given("--name"), workDir: given("--workdir"), move: flag("--move"), isolated }, narrowing ? option("--code") : await editCode());
        console.log(t("cli.guard.registry.project_done", { id: target, name: result.project.name, dir: result.project.workDir }));
        if (isolated !== undefined) console.log(t(result.project.isolated ? "cli.guard.registry.isolated_on" : "cli.guard.registry.isolated_off"));
        if (result.moved) console.log(t(result.transcripts ? "cli.guard.registry.moved_with_talks" : "cli.guard.registry.moved", { from: result.moved.from, to: result.moved.to }));
        return 0;
      }
      if (sub === "agent") {
        const id = target.replace(/^[a-z-]+:/, "");
        const result = editAgent(id, { name: given("--name"), role: given("--role"), promptFile: given("--prompt-file") }, await editCode());
        console.log(t("cli.guard.registry.agent_done", { id, name: result.agent.purpose }));
        if (result.prompt) console.log(t("cli.guard.registry.prompt_done"));
        return 0;
      }
      console.log(usage());
      return 2;
    }
    case "revert": {
      const ref = resolveAgentRef(positional);
      revertAccess(ref.kind, ref.id);
      console.log(t("cli.guard.revert.done", { ref: `${ref.kind}:${ref.id}` }));
      return 0;
    }
    case "enforce": {
      const kind = option("--kind");
      const dir = option("--dir");
      const id = option("--id") || (dir ? basename(resolve(dir)) : "");
      const decision = await enforceAtLaunch(kind, id, { dir, token: process.env.TELEGRAM_BOT_TOKEN ?? "", dryRun: flag("--dry-run") });
      if (flag("--json")) printJson(decision);
      else console.log(decision.message);
      return decision.start ? 0 : 3;
    }
    default:
      console.log(usage());
      return command === "help" || command === "--help" ? 0 : 2;
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  // JSON и enforce читают программы (лаунчер, панель): там текст ядра по-русски.
  if (flag("--json")) printJson({ start: false, state: "error", message: messageOf(error, translator("ru")) });
  else {
    const out = command === "enforce" ? translator("ru") : t;
    console.error(out("cli.guard.error", { error: messageOf(error, out) }));
  }
  process.exitCode = command === "enforce" ? 3 : 1;
}
