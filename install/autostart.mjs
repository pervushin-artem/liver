// Автозапуск панели при входе в систему на Linux и macOS (console-core/platform/autostart.mjs).
//   node install/autostart.mjs on | off | status
// Сообщения — на языке панели (settings.json), пока язык не выбран — по-английски.

import { panelTranslator } from "../console-core/i18n.mjs";
import { autostartFile, autostartNeedsLinger, autostartStatus, disableAutostart, enableAutostart } from "../console-core/platform/autostart.mjs";

const t = panelTranslator();

try {
  const command = process.argv[2];
  if (command === "on") {
    console.log(t("install.autostart.enabled", { file: await enableAutostart() }));
    console.log(t("install.autostart.moved_hint"));
    if (autostartNeedsLinger()) console.log(t("install.autostart.linger_hint"));
  } else if (command === "off") {
    await disableAutostart();
    console.log(t("install.autostart.disabled"));
  } else if (command === "status") {
    console.log(`${t(`install.autostart.${autostartStatus()}`)}: ${autostartFile()}`);
  } else {
    console.error(t("install.autostart.usage"));
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
