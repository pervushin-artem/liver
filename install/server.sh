#!/bin/bash
# Liver на сервер без экрана (Ubuntu, Debian) — одной командой, по SSH (docs/СЕРВЕР.md):
#   curl -fsSL https://raw.githubusercontent.com/pervushin-artem/liver/main/install/server.sh | sudo bash
#
# Что делает: ставит из репозитория системы git, tmux и ещё несколько программ; заводит обычного пользователя
# liver без пароля; кладёт программу в /opt/Liver (папка видна только ему) со своим Node; дальше — от имени
# liver: install/install-server.mjs и служба systemd этого пользователя, которая работает и без входа (linger).
# Порты наружу не открывает, настройки SSH и межсетевого экрана не меняет. Повторный запуск безопасен: ставит
# недостающее, данные и работающую панель не трогает.
#
# Права root нужны только этому файлу и команде /usr/local/bin/liver, которую он пишет. Ни он, ни она никогда не
# выполняют от root файлы из /opt/Liver: их меняют агенты, у которых прав root нет.
#
# LIVER_REPO, LIVER_REF — другой репозиторий и ветка (проверки). Весь код — в функции: оборванная загрузка не
# выполнит половину.

set -euo pipefail

say() { printf '%s\n' "$*"; }
die() { printf 'Liver: %s\n' "$*" >&2; exit 1; }

LIVER_USER=liver
BASE=/opt/Liver
APP=$BASE/app
SSH_LIMITS=/etc/ssh/sshd_config.d/liver.conf
SYSTEM_PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# Программа liver не должна получить терминал администратора: из него она читала бы набранное и печатала бы в него
# команды. Её вывод идёт через cat, код выхода — её.
apart() {
  if [ -t 0 ]; then apart "$@" </dev/null; return; fi
  { { setsid -w "$@" 2>&1 >&3 3>&- | cat >&2; } 3>&1 | cat; }
}
# От имени liver — с чистым окружением, но с прокси: токены и ключи вошедшего администратора ему не нужны.
as_liver() {
  local vars=(HOME="$LIVER_HOME" USER=$LIVER_USER LOGNAME=$LIVER_USER SHELL=/bin/bash PATH=$SYSTEM_PATH LANG=C.UTF-8
    XDG_RUNTIME_DIR="/run/user/$LIVER_UID" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$LIVER_UID/bus")
  local name
  for name in http_proxy https_proxy no_proxy all_proxy HTTP_PROXY HTTPS_PROXY NO_PROXY ALL_PROXY; do
    [ -z "${!name-}" ] || vars+=("$name=${!name}")
  done
  (cd / && apart runuser -u $LIVER_USER -- env -i "${vars[@]}" "$@")
}

check_system() {
  [ "$(id -u)" = 0 ] || die "запустите от администратора: … | sudo bash / run it as an administrator: … | sudo bash"
  [ -r /etc/os-release ] || die "нужен Ubuntu или Debian / Ubuntu or Debian is required"
  # shellcheck source=/dev/null
  case " $(. /etc/os-release; echo "${ID-} ${ID_LIKE-}") " in
    *" debian "*|*" ubuntu "*) ;;
    *) die "нужен Ubuntu или Debian / Ubuntu or Debian is required" ;;
  esac
  [ -d /run/systemd/system ] || die "нужен systemd: панель держит его служба / systemd is required"
  case $(uname -m) in
    x86_64) NODE_TARGET=linux-x64 ;;
    aarch64) NODE_TARGET=linux-arm64 ;;
    *) die "процессор $(uname -m) не подходит: нужен x86_64 или aarch64 / unsupported CPU" ;;
  esac
}

install_packages() {
  say "Ставлю программы системы / Installing system packages"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  apt-get install -y -q --no-install-recommends adduser ca-certificates curl dbus-user-session git libpam-systemd procps tmux unzip util-linux xz-utils
}

make_user() {
  if ! id -u $LIVER_USER >/dev/null 2>&1; then
    say "Завожу пользователя $LIVER_USER / Creating the user $LIVER_USER"
    adduser --quiet --disabled-password --gecos "Liver agent panel" $LIVER_USER
  fi
  local privileged
  LIVER_UID=$(id -u $LIVER_USER)
  LIVER_HOME=$(getent passwd $LIVER_USER | cut -d: -f6)
  [ "$LIVER_UID" != 0 ] || die "пользователь $LIVER_USER не должен быть root / the user $LIVER_USER must not be root"
  # Имя мог занять человек: агенты с правами администратора — это root у любого, кто убедит агента.
  case " $(id -nG $LIVER_USER) " in
    *" sudo "*|*" admin "*|*" wheel "*|*" docker "*|*" lxd "*|*" libvirt "*|*" disk "*) privileged=1 ;;
    *) privileged= ;;
  esac
  [[ $(LC_ALL=C sudo -n -l -U $LIVER_USER 2>/dev/null) != *'may run'* ]] || privileged=1
  [ -z "$privileged" ] || die "у пользователя $LIVER_USER есть права администратора: агенты получили бы их. Переименуйте его или заберите права / the user $LIVER_USER has administrator rights, and the agents would get them"
  # Служба пользователя живёт с включения сервера, а не со входа человека.
  loginctl enable-linger $LIVER_USER
  local try
  for try in $(seq 60); do
    [ -S "/run/user/$LIVER_UID/bus" ] && return
    sleep 1
  done
  die "systemd не запустил службы пользователя $LIVER_USER (ждал $try с) / systemd did not start the services of $LIVER_USER"
}

# Ключ туннеля ограничен портом панели (liver key), но порт в нём — только TCP: через сокеты пользователя liver
# (D-Bus) ключ выполнял бы команды. Запретить это можно лишь в настройках sshd; касаются они одного liver.
limit_ssh() {
  local file=$SSH_LIMITS text
  [ -d "${file%/*}" ] || return 0   # SSH-сервера нет — нет и туннеля
  text="# Liver: https://github.com/pervushin-artem/liver
Match User $LIVER_USER
  AllowStreamLocalForwarding no
  AllowTcpForwarding local
  AllowAgentForwarding no
  X11Forwarding no
  PermitTunnel no"
  [ "$text" != "$(cat "$file" 2>/dev/null)" ] || return 0
  printf '%s\n' "$text" >"$file"
  install -d -m 755 /run/sshd
  if [[ $(/usr/sbin/sshd -T -C "user=$LIVER_USER,host=localhost,addr=127.0.0.1") == *'allowstreamlocalforwarding no'* ]]; then
    systemctl try-reload-or-restart ssh.service || true   # не запущен — прочтёт настройки при входе
  else
    rm -f "$file"
    die "sshd не принял $file / sshd did not accept $file"
  fi
}

place_program() {
  [ ! -L $BASE ] || die "$BASE — ссылка / is a symlink"
  [ -d $BASE ] || install -d -o $LIVER_USER -g "$(id -g $LIVER_USER)" -m 700 $BASE
  [ "$(stat -c %u $BASE)" = "$LIVER_UID" ] || die "$BASE принадлежит другому пользователю / belongs to another user"
  as_liver test -d $APP/.git && return
  say "Скачиваю Liver / Downloading Liver"
  as_liver rm -rf $APP.new
  as_liver git clone -q --branch "${LIVER_REF:-main}" "${LIVER_REPO:-https://github.com/pervushin-artem/liver.git}" $APP.new
  as_liver mv $APP.new $APP
}

# Node — тот, с которым проверена панель: версия, адрес и сумма — в tools/package-parts.json самой программы.
place_node() {
  local part version base file sum
  part=$(as_liver sed -n '/^  "node": {/,/^  }/p' $APP/tools/package-parts.json | tr -d ' \r\n')
  version=$(sed -n 's/.*"version":"\([0-9.]*\)".*/\1/p' <<<"$part")
  base=$(sed -n 's/.*"base":"\(https:[^"]*\)".*/\1/p' <<<"$part")
  file=$(sed -n "s/.*\"$NODE_TARGET\":\[\"\([^\"]*\)\",\"[0-9a-f]\{64\}\"\].*/\1/p" <<<"$part")
  sum=$(sed -n "s/.*\"$NODE_TARGET\":\[\"[^\"]*\",\"\([0-9a-f]\{64\}\)\"\].*/\1/p" <<<"$part")
  [ -n "$version" ] && [ -n "$base" ] && [ -n "$file" ] && [ -n "$sum" ] || die "в tools/package-parts.json нет Node для $NODE_TARGET / no Node for $NODE_TARGET"
  [ "$(as_liver $APP/runtime/node/bin/node --version 2>/dev/null || true)" != "v$version" ] || return 0
  say "Ставлю Node $version / Installing Node $version"
  # shellcheck disable=SC2016 # подстановки делает оболочка liver
  as_liver bash -euc '
    runtime=$1 url=$2 sum=$3
    mkdir -p "$runtime"
    rm -rf "$runtime/.node-new"
    mkdir "$runtime/.node-new"
    curl -fsSL --retry 3 -o "$runtime/.node-new/node.tar.gz" "$url"
    printf "%s  %s\n" "$sum" "$runtime/.node-new/node.tar.gz" | sha256sum --check --quiet
    mkdir "$runtime/.node-new/node"
    tar -xzf "$runtime/.node-new/node.tar.gz" -C "$runtime/.node-new/node" --strip-components=1
    rm -rf "$runtime/.node-old"
    [ ! -e "$runtime/node" ] || mv "$runtime/node" "$runtime/.node-old"
    mv "$runtime/.node-new/node" "$runtime/node"
    rm -rf "$runtime/.node-new" "$runtime/.node-old"
  ' node "$APP/runtime" "$base$file" "$sum"
}

place_command() {
  local file
  file=$(mktemp /usr/local/bin/.liver.XXXXXX)
  cat >"$file" <<'COMMAND'
#!/bin/bash
# Liver на этом сервере (docs/СЕРВЕР.md). Пишет install/server.sh. Панель и её команды работают от имени
# пользователя liver: от root файлы из /opt/Liver не выполняются никогда — их меняют агенты.
set -euo pipefail
LIVER_USER=liver
CLI=(/opt/Liver/app/runtime/node/bin/node /opt/Liver/app/web-panel/cli.mjs)
UNIT=liver-panel.service
LIVER_UID=$(id -u $LIVER_USER)
LIVER_HOME=$(getent passwd $LIVER_USER | cut -d: -f6)

[ "$(id -u)" = 0 ] || [ "$(id -u)" = "$LIVER_UID" ] || exec sudo -- "$0" "$@"

# Программа liver не должна получить терминал администратора: из него она читала бы набранное и печатала бы в него
# команды. Её вывод идёт через cat, код выхода — её.
apart() {
  if [ -t 0 ]; then apart "$@" </dev/null; return; fi
  { { setsid -w "$@" 2>&1 >&3 3>&- | cat >&2; } 3>&1 | cat; }
}
as_liver() {
  local vars=(HOME="$LIVER_HOME" USER=$LIVER_USER LOGNAME=$LIVER_USER SHELL=/bin/bash LANG=C.UTF-8 TERM="${TERM:-dumb}"
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
    XDG_RUNTIME_DIR="/run/user/$LIVER_UID" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$LIVER_UID/bus")
  cd /
  if [ "$(id -u)" = "$LIVER_UID" ]; then env -i "${vars[@]}" "$@"
  # Терминал — свой (--pty) или никакого.
  elif [ -t 0 ] && [ -t 1 ]; then runuser --pty -u $LIVER_USER -- env -i "${vars[@]}" "$@"
  else apart runuser -u $LIVER_USER -- env -i "${vars[@]}" "$@"
  fi
}
service() { as_liver systemctl --user "$1" $UNIT; }

# Ключи SSH, которым можно открыть туннель к панели, и больше ничего: ни терминала, ни других портов. Читает
# строки authorized_keys; берёт только ключи без своих настроек, повторно не добавляет. Ни одного — код 1. Пишет сам liver: от root
# в его папку писать нельзя — на месте файла может оказаться ссылка.
add_keys() {
  local port
  port=$(as_liver "${CLI[@]}" port </dev/null | tr -cd 0-9)
  [ -n "$port" ] || { echo "Панель ещё не запускалась / The panel has not been started yet: sudo liver start" >&2; exit 1; }
  # shellcheck disable=SC2016 # подстановки делает оболочка liver
  as_liver bash -euc '
    umask 077
    mkdir -p ~/.ssh
    touch ~/.ssh/authorized_keys
    taken=
    while read -r type key note || [ -n "$type" ]; do
      key=${key%$'\''\r'\''}
      case $type in ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp*|sk-ssh-ed25519@*|sk-ecdsa-sha2-nistp256@*) ;; *) continue ;; esac
      [[ $key =~ ^[A-Za-z0-9+/=]+$ ]] || continue
      taken=1
      line="restrict,port-forwarding,permitopen=\"127.0.0.1:$1\",command=\"/usr/local/bin/liver tunnel\" $type $key liver-tunnel"
      grep -qxF -- "$line" ~/.ssh/authorized_keys && continue
      # Прежняя запись этого ключа (сменился порт) уходит; строки, которые добавил не liver, остаются.
      awk -v key="$key" "!(\$NF == \"liver-tunnel\" && index(\$0, \" \" key \" \"))" ~/.ssh/authorized_keys >~/.ssh/authorized_keys.new
      printf "%s\n" "$line" >>~/.ssh/authorized_keys.new
      mv ~/.ssh/authorized_keys.new ~/.ssh/authorized_keys
    done
    [ -n "$taken" ]
  ' keys "$port"
}
has_keys() { as_liver grep -qs "liver-tunnel$" "$LIVER_HOME/.ssh/authorized_keys"; }
need_root() { [ "$(id -u)" = 0 ] || { echo "sudo liver $1" >&2; exit 1; }; }

# Адрес и порт, по которым вошёл сам администратор: sudo их из окружения убирает, у его процесса они есть.
ssh_connection() {
  local pid=$$ found
  while [ "${pid:-0}" -gt 1 ]; do
    found=$(tr '\0' '\n' <"/proc/$pid/environ" 2>/dev/null | sed -n 's/^SSH_CONNECTION=//p') || true
    [ -z "$found" ] || { echo "$found"; return; }
    pid=$(sed -n 's/^PPid:[[:space:]]*//p' "/proc/$pid/status" 2>/dev/null) || return 0
  done
}

link() {
  need_root link
  local home args=("$@") client_ip client_port server_ip server_port
  home=$(getent passwd "${SUDO_USER:-root}" | cut -d: -f6)
  [ ! -r "$home/.ssh/authorized_keys" ] || add_keys <"$home/.ssh/authorized_keys" || true
  if ! has_keys; then
    echo "Нет ключа SSH для туннеля. Добавьте открытый ключ своего компьютера (на нём: cat ~/.ssh/id_ed25519.pub):" >&2
    echo "No SSH key for the tunnel. Add the public key of your own computer (on it: cat ~/.ssh/id_ed25519.pub):" >&2
    echo "  echo 'ssh-ed25519 AAAA…' | sudo liver key" >&2
    exit 1
  fi
  if [ $# = 0 ]; then
    read -r client_ip client_port server_ip server_port <<<"$(ssh_connection)" || true
    [ -z "${server_ip-}" ] || args=(--host "$server_ip" --ssh-port "${server_port:-22}")
  fi
  as_liver "${CLI[@]}" link "${args[@]}"
}

case ${1-} in
  start) service start && as_liver "${CLI[@]}" status --wait 120 ;;
  # Второй шаг — за агентами, которые остались без службы: панель могли остановить, а их — нет.
  stop) service stop; as_liver "${CLI[@]}" stop ;;
  restart) if service is-active >/dev/null; then as_liver "${CLI[@]}" restart; else service start && as_liver "${CLI[@]}" status --wait 120; fi ;;
  log) need_root log; shift; exec journalctl -n 100 "$@" _UID="$LIVER_UID" _SYSTEMD_USER_UNIT=$UNIT + _UID="$LIVER_UID" USER_UNIT=$UNIT ;;
  key)
    need_root key
    add_keys || { echo "Это не открытый ключ SSH, нужна строка вида «ssh-ed25519 AAAA…» / Not an SSH public key" >&2; exit 1; }
    echo ok ;;
  link) shift; link "$@" ;;
  *) as_liver "${CLI[@]}" "$@" ;;
esac
COMMAND
  chmod 755 "$file"
  mv -f "$file" /usr/local/bin/liver
}

main() {
  check_system
  install_packages
  make_user
  limit_ssh
  place_program
  place_node
  place_command
  as_liver $APP/runtime/node/bin/node $APP/install/install-server.mjs
  /usr/local/bin/liver status --wait 180 || die "панель не поднялась, причина: sudo liver log / the panel did not start, see: sudo liver log"
  say ""
  say "Готово. Дальше — первая настройка / Done. Next, the first setup:   sudo liver setup"
  say "Страница панели со своего компьютера / The panel page from your computer:   sudo liver link"
}

main "$@"
