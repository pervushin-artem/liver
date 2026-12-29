// Семейство системы — для кода, который по системам устроен целиком по-разному (пробы
// железа, тексты подсказок по системе): одна развилка вместо трёх сравнений. Решение одной
// возможности («есть ли chmod», «нужна ли оболочка») — своей функцией по смыслу из этой же
// папки, а не systemKind(): так видно, ЧТО решается (docs/ЭТАЛОН-КОДА.md, «Все системы»).

/**
 * "windows", "macos", "linux" или null — система, которую Liver не поддерживает. Сравнение с
 * "linux" вне platform/ считается решением по системе (tests/test-code-standard.mjs): третью
 * ветку пишут как «else if (kind)».
 */
export function systemKind(platform = process.platform) {
  return { win32: "windows", darwin: "macos", linux: "linux" }[platform] ?? null;
}

/** Может ли это быть Linux внутри Windows (WSL): по ядру видно только на Linux. */
export function mayRunInWsl(platform = process.platform) {
  return systemKind(platform) === "linux";
}

/** Важны ли для сборок библиотека C и её версия (glibc, musl): Linux. */
export function libcMatters(platform = process.platform) {
  return systemKind(platform) === "linux";
}

/** Mac на процессоре Intel: для него нет сборок с ускорением. Процессор — явно: из отчёта о железе. */
export function isIntelMac(platform, arch) {
  return systemKind(platform) === "macos" && arch === "x64";
}
