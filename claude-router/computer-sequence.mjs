// Управление компьютером: шаги computer_sequence и сдвиг мыши → команды драйвера. Чистые функции:
// всё проверено до первого нажатия (computer-actions.mjs исполняет).
import { MAX_DELTA, MAX_MOVE_MS, MAX_SEQ_MS, MAX_SEQ_STEPS } from "./computer-defs.mjs";
import { forbidCtrlEsc, normKey, num, parseButton, parseKeys, relativeSteps } from "./computer-input.mjs";

// Короткое нажатие в серии: игра опрашивает клавиши раз в кадр, нажатие без паузы она пропустит.
const TAP_MS = 50;

/** Сдвиг мыши dx, dy (duration_ms — плавно) → { op, ms }. */
export function moveBy(args, { rand }) {
  const dx = Math.round(num(args.dx, "dx")), dy = Math.round(num(args.dy, "dy"));
  if (Math.abs(dx) > MAX_DELTA || Math.abs(dy) > MAX_DELTA) throw new Error(`dx, dy: не больше ${MAX_DELTA} за раз`);
  if (!dx && !dy) throw new Error("dx, dy: оба ноль — сдвигать нечего");
  const want = args.duration_ms === undefined || args.duration_ms === null ? 0 : Math.round(num(args.duration_ms, "duration_ms"));
  if (want < 0 || want > MAX_MOVE_MS) throw new Error(`duration_ms: от 0 до ${MAX_MOVE_MS}`);
  const { steps, stepMs, ms } = relativeSteps(dx, dy, want, { rand });
  return { op: { op: "moveBy", dx, dy, steps, stepMs }, ms };
}

const tap = (what) => ({ plan: [{ op: { op: "down", ...what } }, { wait: TAP_MS }, { op: { op: "up", ...what } }], ms: TAP_MS });

/** Один шаг → { plan, ms }; held — что зажато к этому шагу, шаг его меняет. */
function planStep(step, held, rand) {
  const button = () => parseButton(step.button) ?? "left";
  switch (String(step?.action ?? "")) {
    case "key_down": {
      const keys = parseKeys(step.keys);
      forbidCtrlEsc(keys, [...held]);
      for (const k of keys) held.add(normKey(k));
      return { plan: [{ op: { op: "down", keys } }], ms: 0 };
    }
    case "key_up": {
      const keys = parseKeys(step.keys);
      for (const k of keys) held.delete(normKey(k));
      return { plan: [{ op: { op: "up", keys } }], ms: 0 };
    }
    case "key": {
      // Нажать, подержать кадр-другой, отпустить; уже зажатое не трогать.
      const keys = parseKeys(step.keys);
      forbidCtrlEsc(keys, [...held]);
      const fresh = keys.filter((k) => !held.has(normKey(k)));
      if (!fresh.length) throw new Error(`${keys.join("+")} уже зажато`);
      return tap({ keys: fresh });
    }
    case "mouse_down": return { plan: [{ op: { op: "down", button: button() } }], ms: 0 };
    case "mouse_up": return { plan: [{ op: { op: "up", button: button() } }], ms: 0 };
    case "click": return tap({ button: button() });
    case "move_by": { const { op, ms } = moveBy(step, { rand }); return { plan: [{ op }], ms }; }
    case "wait": {
      const ms = Math.round(num(step.ms, "ms"));
      if (ms < 0) throw new Error("ms: не меньше 0");
      return { plan: [{ wait: ms }], ms };
    }
    default: throw new Error("action — key_down, key_up, key, mouse_down, mouse_up, click, move_by или wait");
  }
}

/** Шаги computer_sequence → план [{ op } | { wait }]; heldKeys — уже зажатые клавиши. */
export function sequencePlan(actions, { heldKeys = [], rand = Math.random } = {}) {
  if (!Array.isArray(actions) || !actions.length) throw new Error("actions: список шагов");
  if (actions.length > MAX_SEQ_STEPS) throw new Error(`actions: не больше ${MAX_SEQ_STEPS} шагов`);
  const held = new Set(heldKeys);
  let total = 0;
  const plan = actions.flatMap((action, i) => {
    try {
      const step = planStep(action, held, rand);
      total += step.ms;
      return step.plan;
    } catch (error) { throw new Error(`шаг ${i + 1}: ${error.message}`); }
  });
  if (total > MAX_SEQ_MS) throw new Error(`паузы и сдвиги серии вместе — ${total} мс, можно до ${MAX_SEQ_MS}`);
  return plan;
}
