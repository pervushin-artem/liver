#!/bin/sh
# .pkg для macOS: ставит программу для человека, который сейчас за компьютером.
set -eu
cd "$(dirname "$0")"
uid=$(stat -f %u /dev/console)
# Установка командой (sudo installer …) без входа на экране.
[ "$uid" != 0 ] || uid=${SUDO_UID:-${LIVER_UID:-0}}
code=0
/bin/sh ./place.sh /Applications/Liver "$uid" "$PWD/payload.tar.gz" || code=$?
# Нет сети (place.sh, код 75): окно «Установка» пишет только «не удалась» — причину говорим сами.
if [ "$code" = 75 ] && [ -z "${COMMAND_LINE_INSTALL:-}" ]; then
  launchctl asuser "$uid" sudo -u "$(id -nu "$uid")" /usr/bin/osascript -e 'display dialog "Для установки нужен интернет — подключитесь и запустите установку снова.\n\nInstalling Liver needs the internet — connect and run the installer again." buttons {"OK"} default button 1 with title "Liver"' >/dev/null 2>&1 || true
fi
[ "$code" = 0 ] || exit "$code"
if [ -z "${COMMAND_LINE_INSTALL:-}" ]; then
  user=$(id -nu "$uid")
  home=$(dscl . -read "/Users/$user" NFSHomeDirectory | sed 's/^NFSHomeDirectory: //')
  launchctl asuser "$uid" sudo -u "$user" open "$home/Applications/Liver.app" || true
fi
