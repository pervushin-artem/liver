// Управление компьютером: разбор клавиш, кнопок и чисел, путь мыши «как рукой», зажатое по
// ответу драйвера (computer.mjs — сессия управления).
import { BUTTONS } from "./computer-defs.mjs";

export const MODIFIER_NAMES = { shift: "shift", ctrl: "ctrl", control: "ctrl", alt: "alt", option: "alt", win: "win", cmd: "win", super: "win", meta: "win" };

/** "ctrl+shift" → ["ctrl", "shift"]; пусто — []. Неизвестное — ошибка, а не тихий клик без клавиши. */
export function parseModifiers(text) {
  const names = String(text ?? "").split("+").map((k) => k.trim().toLowerCase()).filter(Boolean);
  const out = [];
  for (const n of names) {
    const m = MODIFIER_NAMES[n];
    if (!m) throw new Error(`modifiers: «${n}» — не клавиша-модификатор (shift, ctrl, alt, win)`);
    if (!out.includes(m)) out.push(m);
  }
  return out;
}

const HUMAN_STEP_MS = 8;

/**
 * Путь мыши «как рукой» (просьба владельца 03.12.2026: агент дёргал мышь рывком). Не прямая
 * и не ровная дуга: лёгкий изгиб, медленный старт и подход, быстрая середина, неровная
 * скорость и едва заметное дрожание руки. Время — по закону Фиттса: дальше — дольше, но
 * не пропорционально. Конец — ровно в цели (клик туда, куда просили).
 * → { points: [[x, y], …] (последняя — to), stepMs }.
 */
export function humanPath(from, to, { rand = Math.random, slow = 1 } = {}) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (!Number.isFinite(dist) || dist < 3) return { points: [[to.x, to.y]], stepMs: HUMAN_STEP_MS };
  const ms = (90 + 120 * Math.log2(1 + dist / 25)) * slow * (0.85 + 0.3 * rand());
  const n = Math.max(6, Math.min(160, Math.round(ms / HUMAN_STEP_MS)));
  // Единичные векторы вдоль и поперёк пути.
  const ux = dx / dist, uy = dy / dist, px = -uy, py = ux;
  const bend = (rand() * 2 - 1) * Math.min(0.1 * dist, 60); // изгиб: рука ведёт по дуге от локтя
  const wobble = Math.min(2.5, 0.6 + dist / 400); // дрожание, пиксели
  const f1 = 1.5 + rand() * 2, f2 = 4 + rand() * 4, ph1 = rand() * 6.3, ph2 = rand() * 6.3;
  const speedJitter = 0.04 * (rand() * 2 - 1);
  const points = [];
  for (let i = 1; i <= n; i++) {
    let t = i / n;
    // Неровная скорость: небольшое монотонное искажение времени.
    t = Math.min(1, Math.max(0, t + speedJitter * Math.sin(Math.PI * t) * Math.sin(2 * Math.PI * f1 * t)));
    const s = t * t * t * (10 - 15 * t + 6 * t * t); // минимальный рывок: плавный разгон и торможение
    const env = Math.sin(Math.PI * s);
    const side = bend * 4 * s * (1 - s) + wobble * env * (0.7 * Math.sin(2 * Math.PI * f1 * s + ph1) + 0.3 * Math.sin(2 * Math.PI * f2 * s + ph2));
    const along = 0.6 * wobble * env * Math.sin(2 * Math.PI * f2 * s + ph1);
    const x = Math.round(from.x + dx * s + px * side + ux * along);
    const y = Math.round(from.y + dy * s + py * side + uy * along);
    const prev = points.at(-1);
    if (!prev || prev[0] !== x || prev[1] !== y) points.push([x, y]);
  }
  const last = points.at(-1);
  if (last[0] !== to.x || last[1] !== to.y) points.push([to.x, to.y]);
  return { points, stepMs: HUMAN_STEP_MS };
}

export const modsNote = (args) => { const m = parseModifiers(args.modifiers); return m.length ? ` с зажатым ${m.join("+")}` : ""; };

export const num = (v, name) => {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name}: нужно число`);
  return n;
};

/**
 * Относительный сдвиг мыши «как рукой» — тем же путём, что humanPath (владелец, 04.12.2026:
 * «не рывком и не по прямой, а как будто человек двигает мышью»): лёгкая дуга, разгон и
 * торможение, дрожание. durationMs — растянуть или сжать на это время; без него — время как
 * у руки (дальше — дольше). → { steps: [dx1, dy1, …] (сумма — ровно dx, dy), stepMs, ms }.
 */
export function relativeSteps(dx, dy, durationMs = 0, { rand = Math.random } = {}) {
  const { points, stepMs: handMs } = humanPath({ x: 0, y: 0 }, { x: dx, y: dy }, { rand });
  const steps = [];
  let px = 0, py = 0;
  for (const [x, y] of points) { steps.push(x - px, y - py); px = x; py = y; }
  const n = points.length;
  if (n === 1) return { steps, stepMs: 0, ms: Math.max(0, durationMs) };
  const stepMs = durationMs > 0 ? Math.max(1, Math.round(durationMs / n)) : handMs;
  return { steps, stepMs, ms: durationMs > 0 ? durationMs : stepMs * n };
}

/** Клавиши через +: ["shift", "w"]; пусто или больше 5 — ошибка. */
export function parseKeys(text, field = "keys") {
  const keys = String(text ?? "").split("+").map((k) => k.trim()).filter(Boolean);
  if (!keys.length || keys.length > 5) throw new Error(`${field}: клавиша или сочетание до 5 клавиш через +`);
  return keys;
}

export const normKey = (k) => { const n = String(k).trim().toLowerCase(); return n === "control" ? "ctrl" : n === "escape" ? "esc" : n; };

export function parseButton(value, field = "button") {
  if (value === undefined || value === null || value === "") return null;
  if (!BUTTONS.includes(value)) throw new Error(`${field}: left, right или middle`);
  return value;
}

export const CTRL_ESC_TEXT = "Ctrl+Esc — кнопка владельца «забрать управление», агенту её нажимать нельзя (и Esc при зажатом Ctrl, и наоборот)";

/** Ctrl и Esc вместе — ни в одном сочетании, ни с учётом уже зажатых клавиш. */
export function forbidCtrlEsc(keys, held = []) {
  const all = [...keys, ...held].map(normKey);
  if (all.includes("ctrl") && all.includes("esc")) throw new Error(CTRL_ESC_TEXT);
}

const BUTTON_NAMES = { left: "левая кнопка мыши", right: "правая кнопка мыши", middle: "средняя кнопка мыши" };
export const heldText = (keys, buttons) => [...keys, ...[...buttons].map((b) => BUTTON_NAMES[b] ?? b)].join(", ");

/** Зажатое по ответу драйвера: { keys, buttons } или null, если драйвер не сообщил. */
export function heldFrom(result) {
  if (!result || (!Array.isArray(result.heldKeys) && !Array.isArray(result.heldButtons))) return null;
  return { keys: [].concat(result.heldKeys ?? []).map(String), buttons: [].concat(result.heldButtons ?? []).map(String) };
}

/** Путь плоским списком [x1, y1, x2, y2, …] — так его одинаково понимают все драйверы. */
export const pairs = (flat) => { const out = []; for (let i = 0; i + 1 < (flat?.length ?? 0); i += 2) out.push([flat[i], flat[i + 1]]); return out; };

/** Уменьшение прямоугольника w x h так, чтобы влезть в max: [ow, oh]. */
export function fit(w, h, max) {
  const k = Math.min(1, max.w / w, max.h / h);
  return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))];
}
