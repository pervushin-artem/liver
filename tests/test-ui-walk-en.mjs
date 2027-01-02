// Осмотр всех страниц, карточек и окон панели во всех состояниях (по-английски) глазами человека.
// Сцены — tests/helpers/ui-scenes.mjs, что ищется — tests/helpers/ui-audit.mjs. Языки — разными
// файлами: вместе они не укладывались бы в предел на файл.

import { walkTest } from "./helpers/ui-walk.mjs";

walkTest("en");
