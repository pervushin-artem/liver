// Поддельный драйвер управления компьютером (claude-router/computer-process.mjs, processDriver):
// два монитора, снимок — несколько байт PNG, каждая команда — строкой в FAKE_COMPUTER_LOG.
// FAKE_COMPUTER_HUMAN=1 — человек за компьютером: действия отклоняются, как у computer-win.ps1.
// FAKE_COMPUTER_STOP_FILE — пока файл есть, следующее действие: «владелец нажал кнопку» (один раз).
import { appendFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

// Зажатое (down/up/release) — в ответах heldKeys/heldButtons, как у computer-win.ps1.
// FAKE_COMPUTER_CRASH_ON — команды через запятую, на которых процесс падает (проверка unstick).
// FAKE_COMPUTER_HANG=1 — конец stdin процесс не завершает: его придётся убить.
// Конец stdin — строка {"op":"EOF"} в журнале: процессу дали выйти самому.
const log = process.env.FAKE_COMPUTER_LOG;
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const held = { keys: new Set(), buttons: new Set() };
const heldInfo = () => ({ heldKeys: [...held.keys], heldButtons: [...held.buttons] });
// FAKE_COMPUTER_PUSH_STOP — появился этот файл: «владелец нажал Ctrl+Esc» — событие
// {"event":"STOPPED"} без запроса, как у computer-win.ps1; дальше действия — STOPPED до resume.
let pushed = false;
const pushFile = process.env.FAKE_COMPUTER_PUSH_STOP;
if (pushFile) {
  const timer = setInterval(() => { if (!pushed && existsSync(pushFile)) { pushed = true; out({ event: "STOPPED" }); } }, 10);
  timer.unref();
}
if (process.env.FAKE_COMPUTER_HANG === "1") setInterval(() => {}, 1000);
const rl = createInterface({ input: process.stdin });
rl.on("close", () => { try { if (log && existsSync(log)) appendFileSync(log, `${JSON.stringify({ op: "EOF" })}\n`); } catch { /* папку уже убрали */ } });
rl.on("line", (line) => {
  const cmd = JSON.parse(line);
  if (log) appendFileSync(log, `${line}\n`);
  if ((process.env.FAKE_COMPUTER_CRASH_ON ?? "").split(",").includes(cmd.op)) process.exit(3);
  if (cmd.op === "release" || (cmd.op === "up" && cmd.all)) { held.keys.clear(); held.buttons.clear(); return out({ id: cmd.id, ok: true, ...(cmd.op === "release" && pushed ? { stopped: true } : {}), ...heldInfo() }); }
  if (cmd.op === "up") { (cmd.keys ?? []).forEach((k) => held.keys.delete(k)); if (cmd.button) held.buttons.delete(cmd.button); return out({ id: cmd.id, ok: true, ...heldInfo() }); }
  // FAKE_COMPUTER_REFUSE — команда, на которую помощник отвечает отказом.
  if (cmd.op === process.env.FAKE_COMPUTER_REFUSE) return out({ id: cmd.id, ok: false, error: "отказ", ...heldInfo() });
  // Закрыть от простоя можно (computer-win.ps1, rest): ничего не зажато и нет файла FAKE_COMPUTER_BUSY.
  if (cmd.op === "rest") return out({ id: cmd.id, ok: true, rest: held.keys.size + held.buttons.size === 0 && !existsSync(process.env.FAKE_COMPUTER_BUSY || "-"), ...heldInfo() });
  // Остановка, случившаяся при прежнем процессе.
  if (cmd.op === "stop") { pushed = true; return out({ id: cmd.id, ok: true }); }
  if (cmd.op === "unstick") return out({ id: cmd.id, ok: true, ...heldInfo() });
  if (cmd.op === "screens") return out({ id: cmd.id, ok: true, cx: 100, cy: -500, screens: [{ x: 16, y: -1080, w: 2560, h: 1080, primary: false }, { x: 0, y: 0, w: 5120, h: 1440, primary: true }] });
  if (cmd.op === "screenshot") { writeFileSync(cmd.path, Buffer.from([0x89, 0x50, 0x4e, 0x47])); return out({ id: cmd.id, ok: true, ow: cmd.ow, oh: cmd.oh, cx: 100, cy: -500 }); }
  if (cmd.op === "resume") { pushed = false; if (pushFile) rmSync(pushFile, { force: true }); return out({ id: cmd.id, ok: true }); }
  if (pushed && cmd.op !== "screens") return out({ id: cmd.id, ok: false, error: "STOPPED" });
  // FAKE_COMPUTER_FAIL_ON — команда, которая отвечает обычной ошибкой (не остановкой).
  if (cmd.op === process.env.FAKE_COMPUTER_FAIL_ON) return out({ id: cmd.id, ok: false, error: "драйвер не смог" });
  // Простой ввода человека (computer-win.ps1, команда idle): FAKE_COMPUTER_IDLE_MS, без него — не узнать.
  if (cmd.op === "idle") return out({ id: cmd.id, ok: true, ...(process.env.FAKE_COMPUTER_IDLE_MS ? { idleMs: Number(process.env.FAKE_COMPUTER_IDLE_MS) } : {}) });
  // Окно в фокусе и уровни целостности (computer-win.ps1, команда foreground): FAKE_COMPUTER_FOREGROUND — JSON-ответ.
  if (cmd.op === "foreground") return out({ id: cmd.id, ok: true, ...JSON.parse(process.env.FAKE_COMPUTER_FOREGROUND || '{"self":8192,"fg":null}') });
  // FAKE_COMPUTER_NOPLACE_ON — команда, на которой Windows «не дала поставить курсор» (NOPLACE).
  if (cmd.op === process.env.FAKE_COMPUTER_NOPLACE_ON) return out({ id: cmd.id, ok: false, error: "NOPLACE" });
  // Окна: FAKE_COMPUTER_WINDOWS — JSON-список, иначе два окна на основном мониторе.
  if (cmd.op === "windows") return out({ id: cmd.id, ok: true, windows: JSON.parse(process.env.FAKE_COMPUTER_WINDOWS || '[{"id":"11","title":"Документ — Word","app":"WINWORD","x":100,"y":200,"w":1600,"h":900},{"id":"22","title":"Почта","app":"chrome","x":-200,"y":-1300,"w":800,"h":600}]') });
  const stop = process.env.FAKE_COMPUTER_STOP_FILE;
  if (stop && existsSync(stop)) { rmSync(stop); return out({ id: cmd.id, ok: false, error: "STOPPED" }); }
  if (process.env.FAKE_COMPUTER_HUMAN === "1") return out({ id: cmd.id, ok: false, error: "HUMAN" });
  if (cmd.op === "down") { (cmd.keys ?? []).forEach((k) => held.keys.add(String(k).toLowerCase())); if (cmd.button) held.buttons.add(cmd.button); return out({ id: cmd.id, ok: true, ...heldInfo() }); }
  // Курсор встал не в точку (FAKE_COMPUTER_PLACED "x,y") дальше допуска команды — NOPLACE до нажатия, как computer-win.ps1.
  if (["move", "click", "drag", "scroll"].includes(cmd.op) && process.env.FAKE_COMPUTER_PLACED && Number.isFinite(cmd.tolerance)) {
    const [px, py] = process.env.FAKE_COMPUTER_PLACED.split(",").map(Number);
    if (Math.abs(px - cmd.x) > cmd.tolerance || Math.abs(py - cmd.y) > cmd.tolerance) return out({ id: cmd.id, ok: false, error: "NOPLACE" });
  }
  return out({ id: cmd.id, ok: true });
});
