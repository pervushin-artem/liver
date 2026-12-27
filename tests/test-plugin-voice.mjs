// Расшифровка голосовых в Telegram-плагине общего режима (console-core/plugin-reply-patch.mjs,
// вставка voice): вставка, повтор, частичные якоря; синтаксис настоящего плагина — bun.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { VOICE_MARK, applyAccessPatch, applyPermissionPatch, applyAlbumPatch, applyCaptionPatch, applyFloodPatch, applyInboundPatch, applyReplyPatch, applyVideoPatch, applyVoicePatch, pluginServerFiles } from "../console-core/plugin-reply-patch.mjs";

const SYNTHETIC = [
  "  const imagePath = downloadImage ? await downloadImage() : undefined",
  "",
].join("\n");

test("голосовые: вставка одна, повтор ничего не меняет, CRLF сохраняется, без якоря — не трогается", () => {
  for (const source of [SYNTHETIC, SYNTHETIC.replaceAll("\n", "\r\n")]) {
    const first = applyVoicePatch(source);
    assert.equal(first.state, "patched");
    assert.match(first.text, /AGENT_CONSOLE_VOICE_SCRIPT/);
    assert.match(first.text, /\[голосовое сообщение — ниже расшифровка, сделанная на этом компьютере автоматически/);
    assert.match(first.text, /расшифровать не вышло' \+ \(agentConsoleVoice\.error/, "при сбое — причина");
    if (source.includes("\r\n")) assert.ok(!/[^\r]\n/.test(first.text), "нет одиночных \\n");
    assert.deepEqual(applyVoicePatch(first.text), { text: first.text, state: "already" });
    assert.equal(first.text.split(VOICE_MARK).length, 2);
  }
  for (const line of SYNTHETIC.split("\n").filter(Boolean)) {
    const source = SYNTHETIC.replace(line, "");
    assert.deepEqual(applyVoicePatch(source), { text: source, state: "no-anchor" }, "частичная правка не ставится");
  }
});

let bun = null;
for (const candidate of ["bun", join(homedir(), ".bun", "bin", "bun.exe"), join(homedir(), ".bun", "bin", "bun")]) {
  try { execFileSync(candidate, ["--version"], { stdio: "ignore" }); bun = candidate; break; } catch { /* дальше */ }
}
const installed = process.env.PLUGIN_SERVER_TS || pluginServerFiles(homedir())[0];

test("настоящий плагин со всеми правками разбирается bun", { skip: !installed ? "плагин не установлен" : !bun && !process.env.PLUGIN_SERVER_TS ? "нет bun" : false }, () => {
  const source = readFileSync(installed, "utf8");
  let text = source;
  for (const apply of [applyReplyPatch, applyCaptionPatch, applyVideoPatch, applyAlbumPatch, applyFloodPatch, applyAccessPatch, applyInboundPatch]) text = apply(text).text;
  const voice = applyVoicePatch(text);
  assert.ok(["patched", "upgraded", "already"].includes(voice.state), voice.state);
  // Последняя в цепочке — срок ответа на запрос разрешения (test-plugin-permission.mjs).
  const permission = applyPermissionPatch(voice.text);
  assert.ok(["patched", "updated", "already"].includes(permission.state), permission.state);
  const dir = mkdtempSync(join(tmpdir(), "plugin-voice-"));
  try {
    writeFileSync(join(dir, "server.ts"), permission.text);
    execFileSync(bun, ["build", "--no-bundle", join(dir, "server.ts")], { stdio: "ignore" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("голосовые: вставка v1 обновляется до нынешней — тот же смысл, язык и срок, что у роутера и моста Codex", async () => {
  const { voiceNote } = await import("../codex-bridge/voice-transcriber.mjs");
  for (const eol of ["\n", "\r\n"]) {
    const fresh = applyVoicePatch(SYNTHETIC.replaceAll("\n", eol)).text;
    // Вставка v1 — нынешняя с прежними строками, как её оставила прошлая версия панели.
    const v1 = fresh.replace(VOICE_MARK, "agent-console: voice v1")
      // без v4: прежний скрипт и разбор ответа
      .replace(/    const nodeScript = [^\r\n]*\r?\n    const script = nodeScript \|\| /, "    const script = ")
      .replace("const python = nodeScript ? 'node' : ", "const python = ")
      .replace(/      const parsed = JSON\.parse\(out\)\r?\n[^\r\n]*\r?\n      return \{ path, text: String\(parsed\.text \?\? ''\)\.trim\(\) \}/, "      return { path, text: String(JSON.parse(out).text ?? '').trim() }")
      .replace(/'--language', \/\^\[a-z\]\{2,3\}\$\/\.test\([^\]]*\? String\(process\.env\.AGENT_CONSOLE_LANG\) : 'ru'\]/, "'--language', 'ru']")
      .replace("timeout: 600000,", "timeout: 180000,")
      .replace(/    \} catch \(e\) \{ return path \? \{ path, text: '', error:[^\r\n]*/, () => "    } catch { return path ? { path, text: '' } : undefined }")
      .replace(/  if \(agentConsoleVoice\) text = text \+[^\r\n]*/, () => "  if (agentConsoleVoice) text = text + (agentConsoleVoice.text ? '\\n\\n[расшифровка голосового, сделана на этом компьютере]\\n' + agentConsoleVoice.text : '\\n\\n[расшифровать не вышло]') + '\\n[файл: ' + agentConsoleVoice.path + ']'");
    assert.notEqual(v1, fresh);
    const up = applyVoicePatch(v1);
    assert.equal(up.state, "upgraded");
    assert.equal(up.text, fresh, "после обновления — как свежая установка");
  }
  assert.match(voiceNote({ text: "привет", path: "/x/a.oga" }), /^\[голосовое сообщение — ниже расшифровка, сделанная на этом компьютере автоматически.*Файл: \/x\/a\.oga\]\nпривет$/s);
  assert.match(voiceNote({ path: "/x/a.oga", error: "нет faster-whisper" }), /расшифровать не вышло \(нет faster-whisper\).*Файл: \/x\/a\.oga/);
  assert.match(voiceNote({ error: "больше 20 МБ" }), /download_attachment/);
});

test("вставка новее, чем знает панель, — файл не трогается; правка с двойным объявлением не пишется", async () => {
  const { hasNewerMark, duplicateDeclarations, patchPluginServer } = await import("../console-core/plugin-reply-patch.mjs");
  assert.equal(hasNewerMark("// agent-console: voice v3", "agent-console: voice v2"), true);
  assert.equal(hasNewerMark("// agent-console: voice v1", "agent-console: voice v2"), false);
  assert.equal(hasNewerMark("// agent-console: voice v2", "agent-console: voice v2"), false);
  assert.deepEqual(duplicateDeclarations("  const agentConsoleVoice = 1\n  const agentConsoleVoice = 2\n"), ["agentConsoleVoice"]);
  const home = mkdtempSync(join(tmpdir(), "plugin-newer-"));
  try {
    const dir = join(home, ".claude", "plugins", "cache", "claude-plugins-official", "telegram", "0.0.7");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "server.ts");
    const body = "// agent-console: voice v9 (будущая версия)\nconst x = 1\n";
    writeFileSync(file, body);
    const [result] = patchPluginServer(home);
    assert.match(result.state, /^newer: .*voice v4/);
    assert.equal(readFileSync(file, "utf8"), body, "файл не тронут");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("голосовые v3: язык панели и 10 минут, как у роутера и моста Codex", async () => {
  const { TIMEOUT_MS } = await import("../codex-bridge/voice-transcriber.mjs");
  const text = applyVoicePatch(SYNTHETIC).text;
  assert.match(text, /'--language', \/\^\[a-z\]\{2,3\}\$\/\.test\(process\.env\.AGENT_CONSOLE_LANG \?\? ''\)/);
  assert.ok(text.includes(`timeout: ${TIMEOUT_MS},`), "срок тот же, что у моста");
  const bridge = readFileSync(new URL("../codex-bridge/bridge.mjs", import.meta.url), "utf8");
  assert.match(bridge, /transcribeVoice\(path, \{ python, language: voiceLanguage\(\) \}\)/, "мост Codex — на языке панели");
  assert.match(bridge, /process\.env\.AGENT_CONSOLE_PYTHON/, "мост Codex понимает общий выбор Python");
});

test("голосовые v4: плагин зовёт тот же модуль, что роутер и мост Codex, причина сбоя — из ответа", async () => {
  const text = applyVoicePatch(SYNTHETIC).text;
  assert.match(text, /const nodeScript = process\.env\.AGENT_CONSOLE_VOICE_NODE_SCRIPT/);
  assert.match(text, /const python = nodeScript \? 'node' :/);
  assert.match(text, /if \(!String\(parsed\.text \?\? ''\)\.trim\(\) && parsed\.error\) throw new Error/);
  for (const rel of ["console-core/launch-claude-shared.mjs", "agents/claude/launch.ps1"]) {
    assert.match(readFileSync(new URL(`../${rel}`, import.meta.url), "utf8"), /AGENT_CONSOLE_VOICE_NODE_SCRIPT[^\n]*transcribe-voice\.mjs/, rel);
  }
  const { main } = await import("../codex-bridge/transcribe-voice.mjs");
  let out = "";
  const voiceDir = mkdtempSync(join(tmpdir(), "plugin-voice-dir-"));
  const code = await main(["/no/such.oga", "--language", "en"], { ...process.env, AGENT_CONSOLE_PYTHON: "liver-no-such-python", AGENT_CONSOLE_VOICE_DIR: voiceDir }, (s) => { out += s; });
  rmSync(voiceDir, { recursive: true, force: true });
  assert.equal(code, 0);
  const parsed = JSON.parse(out);
  assert.equal(parsed.text, "");
  assert.match(parsed.error, /liver-no-such-python/, "причина, а не «Command failed»");
});
