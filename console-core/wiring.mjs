// Связка модулей одного процесса (корень сборки и фабрики createX). Модуль получает общий
// объект: значения берёт сразу, а функции других модулей — через late(target): обёртка ищет
// функцию при вызове, так модули могут звать друг друга по кругу, как функции одного файла.
// assertWired после сборки проверяет, что каждая запрошенная функция есть: опечатка видна
// при запуске, а не на редком пути посреди работы. label — чья сборка, для текста ошибки.

const wanted = new WeakMap();

/** Функции target по имени (деструктуризацией); каждая ищется в target при вызове. */
export function late(target, label = "сборка") {
  if (!wanted.has(target)) wanted.set(target, new Set());
  const names = wanted.get(target);
  return new Proxy({}, {
    get(_target, name) {
      if (typeof name !== "string") return undefined;
      names.add(name);
      return (...args) => {
        const fn = target[name];
        if (typeof fn !== "function") throw new Error(`${label}: функция ${name} не подключена`);
        return fn(...args);
      };
    },
  });
}

/** Все функции, запрошенные через late(target), подключены; иначе — ошибка со списком. */
export function assertWired(target, label = "сборка") {
  const missing = [...(wanted.get(target) ?? [])].filter((name) => typeof target[name] !== "function");
  if (missing.length) throw new Error(`${label}: не подключены ${missing.join(", ")}`);
}
