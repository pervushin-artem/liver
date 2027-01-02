/** Аргументы команды: { positional, options }. «--имя значение»; без значения (дальше «--…» или конец) — true. */
export function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { positional.push(a); continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) options[a.slice(2)] = true;
    else { options[a.slice(2)] = next; i++; }
  }
  return { positional, options };
}
