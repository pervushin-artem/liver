// Синяя рамка по краям монитора, пока агент управляет компьютером (claude-router/computer-frame.mjs):
// полосы не перекрываются, у каждого пикселя одна плотность, углы не темнее краёв. Окон не
// открывает: геометрия и пиксели считаются в памяти.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { FRAME_COLOR, frameLook, frameStrips, stripPixels } from "../claude-router/computer-frame.mjs";

const SIZES = [[1920, 1080], [5120, 1440], [1366, 768], [2560, 1600], [1001, 777], [90, 60], [30, 20], [1, 1], [0, 0]];

/** Сколько раз каждый пиксель экрана покрыт полосами. */
function coverage(width, height, strips) {
  const count = new Uint8Array(width * height);
  for (const s of strips) {
    assert.ok(s.x >= 0 && s.y >= 0 && s.x + s.w <= width && s.y + s.h <= height, `полоса в пределах экрана ${width}×${height}: ${JSON.stringify(s)}`);
    assert.ok(s.w > 0 && s.h > 0, "пустых полос нет");
    for (let y = s.y; y < s.y + s.h; y++) for (let x = s.x; x < s.x + s.w; x++) count[y * width + x]++;
  }
  return count;
}

test("рамка: полосы не перекрываются и ровно покрывают кольцо у края — на любых экранах", () => {
  for (const [w, h] of SIZES) {
    for (const reach of [0, 1, 40, 44, 90, 500]) {
      const count = coverage(w, h, frameStrips(w, h, reach));
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const inRing = Math.min(x, y, w - 1 - x, h - 1 - y) < reach;
        assert.equal(count[y * w + x], inRing ? 1 : 0, `${w}×${h}, полоса ${reach}: пиксель (${x}, ${y}) покрыт ${count[y * w + x]} раз`);
      }
    }
  }
  assert.deepEqual(frameStrips(1920, 1080, 44).map((s) => [s.x, s.y, s.w, s.h]), [[0, 0, 1920, 44], [0, 1036, 1920, 44], [0, 44, 44, 992], [1876, 44, 44, 992]], "верх и низ во всю ширину, бока — между ними");
});

/** Плотность каждого пикселя экрана, собранная из полос, как на странице плашки. */
function render(width, height, look) {
  const alpha = new Uint8Array(width * height);
  for (const s of frameStrips(width, height, look.alphas.length)) {
    const px = stripPixels(s, width, height, look, FRAME_COLOR);
    assert.equal(px.length, s.w * s.h * 4);
    for (let j = 0; j < s.h; j++) for (let i = 0; i < s.w; i++) {
      const p = (j * s.w + i) * 4;
      assert.deepEqual([px[p], px[p + 1], px[p + 2]], [...FRAME_COLOR]);
      alpha[(s.y + j) * width + s.x + i] = px[p + 3];
    }
  }
  return alpha;
}

test("рамка: угол — одна рамка, не темнее края и без шва; линия у края — ровная по всему кругу", () => {
  for (const scale of [1, 1.25, 2]) {
    const look = frameLook(scale);
    const [w, h] = [Math.round(800 * scale), Math.round(500 * scale)];
    const alpha = render(w, h, look);
    const at = (x, y) => alpha[y * w + x];
    const glowMax = look.alphas[look.line];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const edge = Math.min(x, y, w - 1 - x, h - 1 - y);
      if (edge < look.line) assert.equal(at(x, y), 255, `линия у края сплошная: (${x}, ${y}), масштаб ${scale}`);
      else assert.ok(at(x, y) <= glowMax, `свечение нигде не плотнее, чем у края: (${x}, ${y}) = ${at(x, y)} > ${glowMax}, масштаб ${scale}`);
      // Четыре угла одинаковы: рамка — одна фигура, без перекоса.
      assert.equal(at(x, y), at(w - 1 - x, y));
      assert.equal(at(x, y), at(x, h - 1 - y));
    }
    // Вдали от углов — ровно вид рамки по глубине.
    const mid = Math.floor(w / 2);
    for (let d = 0; d < look.alphas.length; d++) assert.equal(at(mid, d), look.alphas[d], `глубина ${d}`);
    // В углу плотность к середине экрана только убывает — по диагонали и вдоль края, без шва.
    for (let d = 1; d < look.alphas.length + 2; d++) assert.ok(at(d, d) <= at(d - 1, d - 1), `диагональ угла: ${d}`);
    for (let y = look.line; y < look.alphas.length; y++) for (let x = look.line + 1; x < look.alphas.length + 2; x++) assert.ok(at(x, y) <= at(x - 1, y), `угол вдоль края: (${x}, ${y})`);
  }
});

test("рамка: вид — линия 3px и тень CSS inset 0 0 28px 6px (до ~45px), Retina — вдвое", () => {
  const one = frameLook(1), two = frameLook(2);
  assert.equal(one.line, 3);
  assert.equal(two.line, 6);
  assert.deepEqual(one.alphas.slice(0, 3), [255, 255, 255]);
  assert.ok(one.alphas.length > 35 && one.alphas.length < 55, `тень видна до ${one.alphas.length}px`);
  assert.ok(Math.abs(two.alphas.length - 2 * one.alphas.length) <= 2, "на Retina тень та же в CSS-пикселях");
  for (let i = one.line + 1; i < one.alphas.length; i++) assert.ok(one.alphas[i] <= one.alphas[i - 1], "тень к середине убывает");
  assert.deepEqual(frameLook(0), one, "неверный масштаб — как 1");
  assert.deepEqual(frameLook(Number.NaN), one);
});

test("рамка: страница плашки рисует её теми же функциями, что проверяют тесты, по полосе на холст", () => {
  // Страница получает frameStrips и stripPixels текстом: функции должны работать без модуля вокруг.
  const strips = new Function(`return ${frameStrips}`)(), pixels = new Function(`return ${stripPixels}`)();
  const look = frameLook(1);
  assert.deepEqual(strips(300, 200, look.alphas.length), frameStrips(300, 200, look.alphas.length));
  for (const s of frameStrips(300, 200, look.alphas.length)) assert.deepEqual(pixels(s, 300, 200, look, FRAME_COLOR), stripPixels(s, 300, 200, look, FRAME_COLOR));
  const overlay = readFileSync(fileURLToPath(new URL("../claude-router/computer-overlay.mjs", import.meta.url)), "utf8");
  assert.match(overlay, /const frameStrips = \$\{frameStrips\}/);
  assert.match(overlay, /const stripPixels = \$\{stripPixels\}/);
  assert.match(overlay, /for \(const s of frameStrips\(width, height, look\.alphas\.length\)\)/);
  assert.doesNotMatch(overlay, /box-shadow:inset/, "рамка не рисуется CSS-тенью");
});
