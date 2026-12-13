// Пауза по 429 в Telegram-плагине (24.11.2026): цикл опроса ждёт не меньше retry_after.
// Без правки он повторял через 1…15 с при запрете в 32 с, каждый повтор продлевал запрет,
// и новый бот так и не услышал сообщений. Проверка исполнением: настоящий цикл опроса
// из установленного server.ts после правок панели гоняется в bun с подставным bot.start.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  FLOOD_MARK, applyAlbumPatch, applyCaptionPatch, applyFloodPatch, applyReplyPatch, applyVideoPatch, pluginServerFiles,
} from "../console-core/plugin-reply-patch.mjs";

const installed = pluginServerFiles(homedir())[0];
const hasPlugin = Boolean(installed && existsSync(installed));
let bun = null;
for (const candidate of ["bun", join(homedir(), ".bun", "bin", "bun.exe"), join(homedir(), ".bun", "bin", "bun")]) {
  try { execFileSync(candidate, ["--version"], { stdio: "ignore" }); bun = candidate; break; } catch { /* дальше */ }
}

function patchedSource() {
  const src = readFileSync(installed, "utf8");
  const all = applyFloodPatch(applyAlbumPatch(applyVideoPatch(applyCaptionPatch(applyReplyPatch(src).text).text).text).text);
  assert.ok(["patched", "already"].includes(all.state), all.state);
  return all.text.replaceAll("\r\n", "\n");
}

test("пауза по 429: якорь находится, правка одна, повтор не дублирует", { skip: hasPlugin ? false : "плагин не установлен" }, () => {
  const out = patchedSource();
  assert.equal((out.match(new RegExp(FLOOD_MARK, "g")) ?? []).length, 1);
  assert.equal(applyFloodPatch(out).state, "already");
  assert.equal(applyFloodPatch("const x = 1\n").state, "no-anchor", "чужой файл не трогается");
});

test("пауза по 429: правка в синтетическом цикле, CRLF сохраняется", () => {
  const src = "    } catch (err) {\r\n      const delay = Math.min(1000 * attempt, 15000)\r\n      await sleep(delay)\r\n";
  const r = applyFloodPatch(src);
  assert.equal(r.state, "patched");
  assert.ok(!/[^\r]\n/.test(r.text), "переводы строк остались CRLF");
  assert.ok(r.text.includes("retry_after"));
});

/** Цикл опроса плагина: bot.start бросает ошибки по очереди, задержки записываются. */
function runLoop(source, errors) {
  const start = source.indexOf("void (async () => {\n  for (let attempt = 1; ; attempt++) {");
  const end = source.indexOf("})()", start);
  assert.ok(start > 0 && end > start, "цикл опроса найден");
  const harness = `
class GrammyError extends Error { error_code: number; parameters: any; constructor(code: number, p: any = {}) { super('e' + code); this.error_code = code; this.parameters = p } }
const ERRORS: any[] = ${JSON.stringify(errors)}
const delays: number[] = []
let shuttingDown = false
// Установленный плагин уже бывает дополнен архивом чата; циклу опроса он не нужен.
const agentConsoleChat: any = undefined
let botUsername = ''
const realSetTimeout = setTimeout
;(globalThis as any).setTimeout = (fn: any, ms: number) => { delays.push(ms); return realSetTimeout(fn, 0) }
const bot = {
  start: async (o: any) => {
    const e = ERRORS.shift()
    if (e) throw e.code ? new GrammyError(e.code, e.parameters) : new Error(e.message)
    o.onStart({ username: 'test_bot' })
  },
  api: { setMyCommands: async () => {} },
}
process.stderr.write = (() => true) as any
await new Promise<void>((done) => {
${source.slice(start, end)}})().then(done)
})
console.log(JSON.stringify({ delays }))
`;
  const dir = mkdtempSync(join(tmpdir(), "plugin-flood-"));
  try {
    const file = join(dir, "h.ts");
    writeFileSync(file, harness);
    const r = spawnSync(bun, ["run", file], { encoding: "utf8", timeout: 20_000 });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split("\n").at(-1));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const skipRun = !hasPlugin ? "плагин не установлен" : !bun ? "нет bun" : false;

test("пауза по 429: ждёт retry_after + 1 с, прочие ошибки — прежний разгон", { skip: skipRun }, () => {
  const { delays } = runLoop(patchedSource(), [
    { code: 429, parameters: { retry_after: 32 } },
    { message: "ECONNRESET" },
    { code: 429, parameters: {} },
  ]);
  assert.deepEqual(delays, [33_000, 2000, 3000]);
});
