// Конец установки (console-core/install-finish.mjs): довести программу до последней правки main.
// Зовут установщики от имени человека — Windows (install/package/windows.iss), Linux и macOS
// (install/package/place.sh) — после install.mjs:
//   node install/finish-install.mjs
// Не вышло — код 3 и причина на языке панели; установку это не роняет: копия рабочая, а панель
// доделает обновление при запуске.

import { finishInstall } from "../console-core/install-finish.mjs";
import { panelTranslator } from "../console-core/i18n.mjs";

const result = await finishInstall();
if (result.ok) console.log(`Liver: ${result.to ?? result.skipped}`);
else console.error(`${panelTranslator()("install.finish_later")}\n${result.error ?? ""}`);
process.exitCode = result.ok ? 0 : 3;
