// Синяя рамка по краям монитора, пока агент управляет компьютером: где её рисовать и какой
// плотности (computer-overlay.mjs — окна Electron на macOS и Linux; та же геометрия у
// Windows — Glow в computer-win-native.ps1, там плотность линейная).
//
// Рамка — одна фигура, углы не темнее краёв и не двойные: у каждого пикселя одна плотность,
// и рисуется он один раз — четырьмя полосами без перекрытия: верх и низ во всю ширину,
// левая и правая — только между ними. Глубина свечения — от скруглённого внутреннего края
// (расстояние до внутреннего прямоугольника): угол плавный, без шва по диагонали, и нигде не
// плотнее, чем у края. Сплошная линия у самого края — прямоугольник, по расстоянию до края.

/** Цвет рамки (#2f7cf6). */
export const FRAME_COLOR = Object.freeze([47, 124, 246]);

// Вид: сплошная линия 3px и под ней тень, как у CSS box-shadow
// «inset 0 0 28px 6px rgba(47,124,246,.55)» (размытие 28px — гауссово с сигмой 14px).
const LINE = 3;
const GLOW_ALPHA = 0.55;
const GLOW_SPREAD = 6;
const GLOW_SIGMA = 14;

// erfc по Абрамовицу и Стигану (7.1.26), ошибка меньше 1.5e-7 — для плотности хватает.
function erfc(z) {
  const t = 1 / (1 + 0.3275911 * Math.abs(z));
  const tail = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * Math.exp(-z * z);
  return z >= 0 ? tail : 2 - tail;
}

/**
 * Вид рамки в пикселях экрана: alphas — плотность (0–255) по глубине от края, [0] — у самого
 * края, длина — докуда рамка видна (дальше плотность меньше половины единицы); line — сколько
 * первых пикселей занимает сплошная линия. Масштаб экрана scale (2 — Retina) переводит
 * CSS-пиксели вида в пиксели экрана.
 */
export function frameLook(scale = 1) {
  const k = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const alphas = [];
  let line = 0;
  for (let i = 0; ; i++) {
    const d = (i + 0.5) / k;
    if (d < LINE) line = i + 1;
    const a = d < LINE ? 1 : GLOW_ALPHA * 0.5 * erfc((d - GLOW_SPREAD) / (GLOW_SIGMA * Math.SQRT2));
    const byte = Math.round(a * 255);
    if (byte < 1) return { alphas, line };
    alphas.push(byte);
  }
}

/**
 * Полосы рамки шириной reach на экране width×height — прямоугольники {x, y, w, h} без
 * перекрытия: верх и низ во всю ширину, левая и правая — между ними. Экран меньше двух
 * полос — полосы делят его пополам; пустых полос нет. Функция замкнута: страница плашки
 * получает её текстом (computer-overlay.mjs).
 */
export function frameStrips(width, height, reach) {
  const w = Math.max(0, Math.floor(width)), h = Math.max(0, Math.floor(height)), r = Math.max(0, Math.floor(reach));
  const top = Math.min(r, Math.floor(h / 2)), bottom = Math.min(r, h - top);
  const left = Math.min(r, Math.floor(w / 2)), right = Math.min(r, w - left);
  const middle = h - top - bottom;
  return [
    { x: 0, y: 0, w, h: top },
    { x: 0, y: h - bottom, w, h: bottom },
    { x: 0, y: top, w: left, h: middle },
    { x: w - right, y: top, w: right, h: middle },
  ].filter((s) => s.w > 0 && s.h > 0);
}

/**
 * Пиксели одной полосы (RGBA, как у ImageData) на экране width×height с видом look
 * (frameLook): линия — по расстоянию до ближайшего края, свечение — по глубине от
 * скруглённого внутреннего края. Функция замкнута (ничего снаружи не берёт): страница плашки
 * получает её текстом (computer-overlay.mjs).
 */
export function stripPixels(strip, width, height, look, color) {
  const { alphas, line } = look;
  const reach = alphas.length;
  const out = new Uint8ClampedArray(strip.w * strip.h * 4);
  for (let j = 0; j < strip.h; j++) {
    for (let i = 0; i < strip.w; i++) {
      const x = strip.x + i, y = strip.y + j;
      const edge = Math.min(x, y, width - 1 - x, height - 1 - y);
      const dx = Math.max(0, reach - x, x - (width - 1 - reach)), dy = Math.max(0, reach - y, y - (height - 1 - reach));
      const depth = edge < line ? edge : Math.max(line, Math.floor(reach - Math.hypot(dx, dy)));
      const a = depth < reach ? alphas[depth] : 0;
      const p = (j * strip.w + i) * 4;
      out[p] = color[0]; out[p + 1] = color[1]; out[p + 2] = color[2]; out[p + 3] = a;
    }
  }
  return out;
}
