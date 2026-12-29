#!/bin/sh
# Сказать человеку, что для установки Liver нужен интернет (place.sh, код 75): окном, если есть
# чем (zenity, kdialog, notify-send), и всегда — в вывод ошибок. Язык — по языку человека.
# Зовут от его имени: /usr/bin/liver (первый запуск из меню) и postinst пакета.
case "${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}" in
  ru*) text="Для установки Liver нужен интернет — подключитесь и откройте Liver снова." ;;
  *) text="Installing Liver needs the internet — connect and open Liver again." ;;
esac
echo "Liver: $text" >&2
if command -v zenity >/dev/null 2>&1 && zenity --error --title=Liver --text="$text" >/dev/null 2>&1; then :
elif command -v kdialog >/dev/null 2>&1 && kdialog --title Liver --error "$text" >/dev/null 2>&1; then :
elif command -v notify-send >/dev/null 2>&1; then notify-send Liver "$text" >/dev/null 2>&1 || true
fi
exit 0
