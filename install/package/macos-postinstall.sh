#!/bin/sh
# .pkg для macOS: ставит программу для человека, который сейчас за компьютером.
set -eu
cd "$(dirname "$0")"
uid=$(stat -f %u /dev/console)
# Установка командой (sudo installer …) без входа на экране.
[ "$uid" != 0 ] || uid=${SUDO_UID:-${LIVER_UID:-0}}
/bin/sh ./place.sh /Applications/Liver "$uid" "$PWD/payload.tar.gz"
if [ -z "${COMMAND_LINE_INSTALL:-}" ]; then
  user=$(id -nu "$uid")
  home=$(dscl . -read "/Users/$user" NFSHomeDirectory | sed 's/^NFSHomeDirectory: //')
  launchctl asuser "$uid" sudo -u "$user" open "$home/Applications/Liver.app" || true
fi
