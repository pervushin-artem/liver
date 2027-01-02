// Управление компьютером: что делает каждый инструмент computer_* с экраном, мышью и клавиатурой
// (computer.mjs — сессия управления: она решает, можно ли; здесь — как).
import { MAX_HOLD_MS, MAX_TEXT, TYPE_CHUNK } from "./computer-defs.mjs";
import { MODIFIER_NAMES, forbidCtrlEsc, heldText, humanPath, modsNote, normKey, num, parseButton, parseKeys, parseModifiers } from "./computer-input.mjs";
import { moveBy, sequencePlan } from "./computer-sequence.mjs";
import { PLACE_TOLERANCE_PX } from "./computer-uipi.mjs";

const SETTLE_MS = 700;
const base64 = (text) => Buffer.from(text, "utf8").toString("base64");

/** keys и button инструмента; оба необязательны. */
function keysAndButton(args) {
  const empty = args.keys === undefined || args.keys === null || args.keys === "";
  return { keys: empty ? [] : parseKeys(args.keys), button: parseButton(args.button) };
}
const opOf = (op, { keys, button }) => ({ op, ...(keys.length ? { keys } : {}), ...(button ? { button } : {}) });

/** session — общее сессии управления (computer.mjs). → run(tool, args) → { text, image? } */
export function createActions({ driver, held, focus, shots, wait, rand, warn }) {
  async function finish(args, done) {
    if (args.screenshot === false) return { text: done };
    await wait(SETTLE_MS);
    const shot = await shots.screenshot();
    return { image: shot.image, text: `${done} ${shot.text}` };
  }

  /** Плавный путь к точке и зажатые клавиши — в команду драйвера. */
  async function human(op, args, target) {
    const { keys } = held.current();
    const mods = parseModifiers(args.modifiers);
    forbidCtrlEsc(mods, keys);
    // Уже зажатое computer_hold не нажимать и не отпускать заново: после действия оно
    // должно остаться зажатым.
    const fresh = mods.filter((m) => !keys.some((k) => MODIFIER_NAMES[k] === m));
    const from = await focus.cursorNow();
    const out = { ...op, stepMs: 8 };
    if (driver.reportsForeground) out.tolerance = PLACE_TOLERANCE_PX;
    if (fresh.length) out.mods = fresh;
    if (from) out.path = humanPath(from, target, { rand }).points.flat();
    return out;
  }

  /** Ввод и снимок после него. point — куда идёт мышь (настоящие пиксели); atCursor — мышь там,
   *  где курсор (кнопка, сдвиг); остальное — assertInputReaches. */
  async function act(op, args, done, { point = null, ...where } = {}) {
    await focus.assertInputReaches(point, where);
    try { await held.call(op); } catch (error) {
      if (error.noPlace) throw await focus.notReached(args);
      throw error;
    }
    return finish(args, done);
  }

  /** Шаг не удался — ничего не оставлять зажатым. */
  async function releaseAfterFailure(error) {
    if (!error.stopped) { try { await held.call({ op: "up", all: true }); } catch (releaseError) { warn(`после сбоя зажатое не отпущено: ${releaseError.message}`); } }
    throw error;
  }

  const tools = {
    computer_screenshot: shots.screenshot,
    computer_windows: shots.listWindows,
    async computer_click(args) {
      const p = shots.toScreen(args.x, args.y);
      const button = ["left", "right", "middle"].includes(args.button) ? args.button : "left";
      const done = `${args.double ? "Двойной клик" : "Клик"} (${args.x}, ${args.y})${modsNote(args)}.`;
      return act(await human({ op: "click", ...p, button, count: args.double ? 2 : 1 }, args, p), args, done, { point: p });
    },
    async computer_move(args) {
      const p = shots.toScreen(args.x, args.y);
      return act(await human({ op: "move", ...p }, args, p), args, `Мышь в (${args.x}, ${args.y})${modsNote(args)}.`, { point: p });
    },
    async computer_drag(args) {
      const from = shots.toScreen(args.x, args.y);
      const to = shots.toScreen(args.to_x, args.to_y);
      const op = await human({ op: "drag", x: from.x, y: from.y, toX: to.x, toY: to.y }, args, from);
      // С зажатой кнопкой рука идёт медленнее и аккуратнее.
      op.dragPath = humanPath(from, to, { rand, slow: 1.4 }).points.flat();
      return act(op, args, `Перетащил (${args.x}, ${args.y}) → (${args.to_x}, ${args.to_y})${modsNote(args)}.`, { point: from, to });
    },
    async computer_scroll(args) {
      const clicks = Math.max(-50, Math.min(50, Math.trunc(num(args.amount, "amount"))));
      if (!clicks) throw new Error("amount: не ноль");
      const p = shots.toScreen(args.x, args.y);
      return act(await human({ op: "scroll", ...p, clicks }, args, p), args, `Прокрутка ${clicks > 0 ? "вниз" : "вверх"} на ${Math.abs(clicks)}${modsNote(args)}.`, { point: p });
    },
    async computer_type(args) {
      const text = String(args.text ?? "");
      if (!text) throw new Error("text: пусто");
      if (text.length > MAX_TEXT) throw new Error(`text: не больше ${MAX_TEXT} знаков за раз`);
      // Кусками по TYPE_CHUNK отдельными командами: между ними защита владельца (Linux и
      // macOS) сверяет мышь, и длинная печать не держит его без ответа минуту.
      const chars = [...text];
      await focus.assertInputReaches();
      for (let i = 0; i < chars.length; i += TYPE_CHUNK) await held.call({ op: "type", text: base64(chars.slice(i, i + TYPE_CHUNK).join("")) });
      return finish(args, `Напечатал ${text.length} зн.`);
    },
    async computer_key(args) {
      const keys = parseKeys(args.keys);
      forbidCtrlEsc(keys, held.current().keys);
      return act({ op: "keys", keys }, args, `Нажал ${keys.join("+")}.`);
    },
    async computer_move_by(args) {
      const { op, ms } = moveBy(args, { rand });
      return act(op, args, `Мышь сдвинута на (${op.dx}, ${op.dy})${ms ? ` за ${ms} мс` : ""}.${held.text()}`, { atCursor: true });
    },
    async computer_hold(args) {
      const { keys, button } = keysAndButton(args);
      if (!keys.length && !button) throw new Error("нужно keys (клавиши через +) и/или button (left, right, middle)");
      const before = held.current();
      forbidCtrlEsc(keys, before.keys);
      const what = heldText(keys, button ? [button] : []);
      const down = opOf("down", { keys, button });
      const atCursor = Boolean(button);
      if (args.duration_ms === undefined || args.duration_ms === null) {
        return act(down, args, `Зажал ${what}: держится, пока не отпустишь (computer_release) или не вызовешь computer_done; само отпустится через 30 с без действий или когда владелец заберёт управление.${held.text({ hint: false })}`, { atCursor, press: atCursor });
      }
      const ms = Math.round(num(args.duration_ms, "duration_ms"));
      if (ms < 1 || ms > MAX_HOLD_MS) throw new Error(`duration_ms: от 1 до ${MAX_HOLD_MS}`);
      // Отпустить только то, что зажал этот вызов: зажатое раньше остаётся.
      const up = { op: "up", keys: keys.filter((k) => !before.keys.includes(normKey(k))), ...(button && !before.buttons.includes(button) ? { button } : {}) };
      await focus.assertInputReaches(null, { atCursor, press: atCursor });
      await held.call(down);
      await wait(ms);
      await held.call(up).catch(releaseAfterFailure);
      return finish(args, `Подержал ${what} ${(ms / 1000).toLocaleString("ru-RU")} с и отпустил.${held.text()}`);
    },
    async computer_release(args) {
      const { keys, button } = keysAndButton(args);
      const all = !keys.length && !button;
      const was = held.current();
      await held.call(all ? { op: "up", all: true } : opOf("up", { keys, button }));
      const freed = all ? heldText(was.keys, was.buttons) : heldText(keys, button ? [button] : []);
      return finish(args, `${all && !freed ? "Ничего не было зажато." : `Отпустил ${all ? "всё: " : ""}${freed}.`}${held.text()}`);
    },
    async computer_sequence(args) {
      const plan = sequencePlan(args.actions, { heldKeys: held.current().keys, rand });
      // Серия только из отпусканий — как computer_release: пробуется всегда.
      // Мышь в серии (кнопка, сдвиг) — окно под курсором, только клавиши — последнее окно агента.
      const inputs = plan.filter((step) => step.op && step.op.op !== "up").map((step) => step.op);
      const mouse = inputs.find((op) => op.button || op.op === "moveBy");
      if (inputs.length) await focus.assertInputReaches(null, { atCursor: Boolean(mouse), press: Boolean(mouse?.button) });
      try {
        for (const step of plan) {
          if (step.wait !== undefined) await wait(step.wait);
          else await held.call(step.op);
        }
      } catch (error) { await releaseAfterFailure(error); }
      return finish(args, `Серия из ${args.actions.length} шагов выполнена.${held.text()}`);
    },
    async computer_done() {
      focus.forget();
      const had = held.any();
      const r = await held.call({ op: "release" });
      return { text: `Готово: ${had ? "зажатое отпущено, " : ""}мышь и клавиатура снова у владельца.`, stopped: r?.stopped === true };
    },
  };

  return async function run(tool, args) {
    if (!Object.hasOwn(tools, tool)) throw new Error(`неизвестный инструмент ${tool}`);
    return tools[tool](args);
  };
}
