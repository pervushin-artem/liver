// Часы моста — по команде теста (node --import <этот файл> bridge.mjs): таймеры с названной паузой
// идут не по настоящим часам, остальные — как обычно. TEST_TIMERS — JSON «пауза в мс → правило»:
//   { "every": 100 }        — вместо этой паузы — 100 мс;
//   { "hold": "<файл>" }    — срок наступает, когда тест создаёт файл (он при этом удаляется, и следующий
//                             такой таймер ждёт нового); взведён — рядом появляется «<файл>.armed».
// Пауза названа точным числом, поэтому проверяется и она: взвёл мост таймер на другой срок — правило
// его не узнает, и тест ждёт зря.
import { existsSync, unlinkSync, writeFileSync } from "node:fs";

const rules = new Map(Object.entries(JSON.parse(process.env.TEST_TIMERS || "{}")).map(([ms, rule]) => [Number(ms), rule]));
const real = { setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval };

function held(file, fire, repeat) {
  // clearTimeout и clearInterval в Node снимают таймер любого вида.
  const timer = real.setInterval(() => {
    if (!existsSync(file)) return;
    try { unlinkSync(file); } catch { return; /* тест ещё не закрыл файл (Windows) — со следующего шага */ }
    if (!repeat) clearInterval(timer);
    fire();
  }, 20);
  writeFileSync(`${file}.armed`, "");
  return timer;
}

for (const name of ["setTimeout", "setInterval"]) {
  const patched = (fn, ms, ...args) => {
    const rule = rules.get(ms);
    if (rule?.hold) return held(rule.hold, () => fn(...args), name === "setInterval");
    return real[name](fn, rule?.every ?? ms, ...args);
  };
  // util.promisify(setTimeout) ищет свою функцию в свойстве — оно остаётся.
  globalThis[name] = Object.defineProperties(patched, Object.getOwnPropertyDescriptors(real[name]));
}
