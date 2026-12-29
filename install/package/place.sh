#!/bin/sh
# Раскладка Liver на Linux и macOS с правами администратора (пакеты .deb и .pkg):
#   place.sh <папка Liver> <номер пользователя> <архив программы>
# Создаёт папку, открытую только этому человеку, распаковывает в неё программу и ставит
# значок — уже от его имени. Программа там есть — ничего не меняет: обновляется она сама.
set -eu
base=$1 uid=$2 payload=$3
case $uid in ''|0|*[!0-9]*) echo "Liver: нужен обычный пользователь / a regular user is required" >&2; exit 1;; esac
user=$(id -nu "$uid")
group=$(id -g "$uid")
if [ "$(uname)" = Darwin ]; then
  home=$(dscl . -read "/Users/$user" NFSHomeDirectory | sed 's/^NFSHomeDirectory: //')
  as_user() { sudo -u "$user" env -i "$@"; }
else
  home=$(getent passwd "$uid" | cut -d: -f6)
  as_user() { runuser -u "$user" -- env -i "$@"; }
fi
[ ! -L "$base" ] || { echo "Liver: $base — ссылка / is a symlink" >&2; exit 1; }
[ ! -e "$base/app" ] || { echo "Liver: уже установлен / already installed: $base"; exit 0; }
[ -d "$base" ] || install -d -o "$uid" -g "$group" -m 700 "$base"
# Папку другого человека не трогаем: писать в неё он не сможет, а здесь сказано почему.
cd /
as_user PATH=/usr/bin:/bin sh -c 'rm -rf "$1/app.new" && mkdir "$1/app.new"' sh "$base"
as_user PATH=/usr/bin:/bin tar -xzf - -C "$base/app.new" < "$payload"
# Установка доводит программу до последней правки с GitHub (install/finish-install.mjs): без
# сети не раскладываем ничего — человек запустит установку снова (Linux — и первый запуск Liver).
if ! as_user PATH=/usr/bin:/bin HOME="$home" "$base/app.new/runtime/bin/git" -C "$base/app.new" ls-remote --exit-code origin refs/heads/main >/dev/null 2>&1; then
  as_user PATH=/usr/bin:/bin rm -rf "$base/app.new"
  echo "Liver: для установки нужен интернет — подключитесь и запустите установку снова / installing Liver needs the internet — connect and run the installer again" >&2
  exit 2
fi
as_user PATH=/usr/bin:/bin mv "$base/app.new" "$base/app"
as_user HOME="$home" USER="$user" LOGNAME="$user" PATH=/usr/bin:/bin:/usr/sbin:/sbin LANG="${LANG:-C.UTF-8}" \
  "$base/app/runtime/node/bin/node" "$base/app/install/install.mjs"
# До последней правки main — до Claude Code: его готовит уже новый код, как на Windows. Не вышло
# (сеть пропала) — копия рабочая и помечена незаконченной: панель доделает обновление при
# запуске; установку это не роняет.
as_user HOME="$home" USER="$user" LOGNAME="$user" PATH=/usr/bin:/bin:/usr/sbin:/sbin LANG="${LANG:-C.UTF-8}" \
  "$base/app/runtime/node/bin/node" "$base/app/install/finish-install.mjs" || true
# Claude Code, плагин Telegram и его библиотеки — часть установки, как у установщика Windows.
# Без сети не выйдет — поставит панель при запуске; установку это не роняет.
as_user HOME="$home" USER="$user" LOGNAME="$user" PATH=/usr/bin:/bin:/usr/sbin:/sbin LANG="${LANG:-C.UTF-8}" \
  "$base/app/runtime/node/bin/node" "$base/app/console-core/claude-setup.mjs" --prepare \
  || echo "Liver: Claude Code поставит панель при запуске / Claude Code will be installed when the panel starts" >&2
