// Связка модулей моста Codex (bridge.mjs — корень сборки). Модуль получает объект моста:
// значения берёт сразу, а функции других модулей — через late(bridge): обёртка ищет функцию
// при вызове, так модули могут звать друг друга по кругу, как функции одного файла.
// assertWired после сборки проверяет, что каждая запрошенная функция есть: опечатка видна
// при запуске, а не на редком пути посреди работы.

const wanted = new WeakMap();

/** Функции моста по имени (деструктуризацией); каждая ищется в bridge при вызове. */
export function late(bridge) {
  if (!wanted.has(bridge)) wanted.set(bridge, new Set());
  const names = wanted.get(bridge);
  return new Proxy({}, {
    get(_target, name) {
      if (typeof name !== "string") return undefined;
      names.add(name);
      return (...args) => {
        const fn = bridge[name];
        if (typeof fn !== "function") throw new Error(`мост Codex: функция ${name} не подключена`);
        return fn(...args);
      };
    },
  });
}

/** Все функции, запрошенные через late(bridge), подключены; иначе — ошибка со списком. */
export function assertWired(bridge) {
  const missing = [...(wanted.get(bridge) ?? [])].filter((name) => typeof bridge[name] !== "function");
  if (missing.length) throw new Error(`мост Codex: не подключены ${missing.join(", ")}`);
}
