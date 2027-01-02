#!/bin/bash
# Проверка Liver на сервере без экрана (checks.yml, server): настоящие установка install/server.sh, systemd, sshd
# и туннель. Только для чистых машин CI, от root:
#   check-server.sh install <папка репозитория>   установка, сбои, туннель, остановка
#   check-server.sh boot                          после перезагрузки: панель поднялась без входа человека
#   check-server.sh versions server|service       версия, у которой падает сервер или служба, возвращается сама
# Между install и boot сервер перезагружает тот, кто зовёт.
set -euo pipefail
[ -n "${CI-}" ] && [ "$(id -u)" = 0 ] || { echo "только для CI, от root" >&2; exit 1; }

unset SUDO_USER SUDO_UID SUDO_GID   # здесь администратор — сам root
PORT=47822
APP=/opt/Liver/app
ORIGIN=/srv/liver-origin/liver.git
WORK=/root/liver-check
NODE=$APP/runtime/node/bin/node
STARTED=$SECONDS

ok() { echo "ok ($((SECONDS - STARTED)) с): $*"; }
fail() {
  echo "НЕТ: $*" >&2
  liver log -n 80 --no-pager >&2 || true
  tail -n 40 /opt/Liver/data/panel/{restart,server,service,update-recovery}.log >&2 2>/dev/null || true
  exit 1
}
# until_ok <секунд> <что> <команда…>
until_ok() {
  local limit=$((SECONDS + $1)) what=$2
  shift 2
  until "$@" >/dev/null 2>&1; do [ $SECONDS -lt $limit ] || fail "не дождались: $what"; sleep 1; done
}
main_pid() { systemctl --user -M liver@ show -p MainPID --value liver-panel.service; }
unit_is() { [ "$(systemctl --user -M liver@ is-active liver-panel.service || true)" = "$1" ]; }
pid_of() { pgrep -u liver -f "^$NODE .*/$1( |\$)" | head -1; }
works() { liver status; }
changed() { local now; now=$(pid_of "$1"); [ -n "$now" ] && [ "$now" != "$2" ]; }
version() { runuser -u liver -- git -C $APP rev-parse HEAD; }

serve_origin() {
  pgrep -f 'git-daemon|git daemon' >/dev/null || git daemon --reuseaddr --detach --export-all --listen=127.0.0.1 --base-path="$(dirname $ORIGIN)"
  until_ok 20 "git daemon" git ls-remote git://127.0.0.1/liver.git
}

do_install() {
  local src=$1 before client link code csrf out
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q >/dev/null
  apt-get install -y -q bsdutils git openssh-server openssh-client iproute2 curl sudo >/dev/null
  mkdir -p $WORK "$(dirname $ORIGIN)" /run/sshd
  git config --global --add safe.directory '*'
  git clone -q --bare "$src" $ORIGIN
  git -C $ORIGIN update-ref refs/heads/main "$(git -C "$src" rev-parse HEAD)"
  serve_origin
  # Ключ администратора — как после заказа сервера: он уже лежит у root.
  mkdir -p -m 700 /root/.ssh
  ssh-keygen -q -t ed25519 -N '' -f $WORK/key
  cat $WORK/key.pub >>/root/.ssh/authorized_keys
  ssh-keygen -q -t ed25519 -N '' -f $WORK/stranger

  # Машина GitHub даёт папку своего пользователя (/run/user/…) всем входящим: настоящий сервер так не делает.
  grep -s XDG_RUNTIME_DIR /etc/environment && sed -i '/^XDG_RUNTIME_DIR=/d' /etc/environment

  LIVER_REPO=git://127.0.0.1/liver.git bash "$src/install/server.sh"
  works || fail "после установки панель не работает"
  ok "установка одной командой"

  [ "$(version)" = "$(git -C $ORIGIN rev-parse main)" ] || fail "поставлена не та версия"
  ! pgrep -u root -f '/opt/Liver/app' || fail "процесс панели работает от root"
  [ "$(stat -c '%U %a' /opt/Liver)" = "liver 700" ] || fail "папка Liver открыта другим"
  ! runuser -u nobody -- ls /opt/Liver >/dev/null 2>&1 || fail "другой пользователь читает папку Liver"
  out=$(ss -Hltn "sport = :$PORT" | awk '{print $4}')
  [ "$out" = "127.0.0.1:$PORT" ] || fail "порт панели слушает не только 127.0.0.1: $out"
  [ ! -e $APP/desktop/node_modules ] && [ -z "$(find $APP/shell -name 'liver-window*' -perm -100 -type f 2>/dev/null)" ] || fail "на сервер без экрана поставлено окно"
  ! su liver -c 'sudo -n true' 2>/dev/null || fail "у пользователя liver есть sudo"
  ok "обычный пользователь, закрытая папка, порт только на 127.0.0.1, окна нет"

  # В терминале администратора программы liver работают в своём терминале, а не в его.
  out=$(script -qec "liver status; /usr/local/bin/liver status >/dev/null && echo finished" /dev/null)
  grep -q finished <<<"$out" || fail "liver в терминале: $out"

  before=$(main_pid)
  LIVER_REPO=git://127.0.0.1/liver.git bash "$src/install/server.sh" >$WORK/again.log 2>&1 || { cat $WORK/again.log; fail "повторная установка"; }
  [ "$(main_pid)" = "$before" ] || fail "повторная установка перезапустила панель"
  ok "повторный запуск установки не трогает работающую панель"

  before=$(pid_of web-panel/server.mjs); kill -9 "$before"
  until_ok 90 "сервер поднят после сбоя" changed web-panel/server.mjs "$before"
  until_ok 30 "панель отвечает" works
  before=$(pid_of console-core/service/service.mjs); kill -9 "$before"
  until_ok 180 "служба поднята после сбоя" changed console-core/service/service.mjs "$before"
  until_ok 60 "служба ведёт обход" works
  before=$(main_pid) && kill -9 "$before"
  until_ok 60 "systemd поднял сторожа" unit_is active
  until_ok 60 "панель отвечает" works
  ok "упавшие сервер, служба и сторож поднимаются"

  before=$(pid_of console-core/service/service.mjs); local guard; guard=$(main_pid)
  liver restart || fail "liver restart"
  [ "$(main_pid)" = "$guard" ] || fail "перезапуск панели не должен менять процесс службы systemd"
  changed console-core/service/service.mjs "$before" || fail "служба агентов не перезапущена"
  before=$(pid_of web-panel/server.mjs)
  systemctl --user -M liver@ reload liver-panel.service
  until_ok 120 "reload меняет сервер" changed web-panel/server.mjs "$before"
  until_ok 120 "панель отвечает после reload" works
  ok "перезапуск: liver restart и systemctl reload"

  # Компьютер человека — отдельная сеть: тот же порт 127.0.0.1 на нём свободен.
  ip netns add client
  ip link add liver-srv type veth peer name eth0 netns client
  ip addr add 10.77.0.1/24 dev liver-srv && ip link set liver-srv up
  ip -n client addr add 10.77.0.2/24 dev eth0 && ip -n client link set eth0 up && ip -n client link set lo up
  systemctl start ssh 2>/dev/null || /usr/sbin/sshd
  client="ip netns exec client"
  local ssh="ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=$WORK/known -o IdentitiesOnly=yes"
  out=$(SSH_CONNECTION="10.77.0.2 50000 10.77.0.1 22" liver link)
  echo "$out"
  grep -qxF "  ssh -L $PORT:127.0.0.1:$PORT liver@10.77.0.1" <<<"$out" || fail "liver link не дал команду туннеля"
  grep -q "http://127.0.0.1:$PORT/login?code=" <<<"$out" || fail "liver link не дал ссылку"
  liver link >/dev/null
  [ "$(grep -c 'liver-tunnel$' ~liver/.ssh/authorized_keys)" = "$(grep -c '^ssh-\|^ecdsa-' /root/.ssh/authorized_keys)" ] || fail "ключ туннеля записан повторно"

  mkfifo $WORK/keys
  # shellcheck disable=SC2086
  $client $ssh -i $WORK/key -L $PORT:127.0.0.1:$PORT liver@10.77.0.1 <$WORK/keys >$WORK/tunnel.log 2>&1 &
  exec 7>$WORK/keys
  until_ok 30 "ссылка в туннеле" grep -q 'login?code=' $WORK/tunnel.log
  link=$(grep -o 'http://127[^ ]*' $WORK/tunnel.log | tail -1)
  echo >&7
  until_ok 20 "Enter — новая ссылка" bash -c "[ \$(grep -c 'login?code=' $WORK/tunnel.log) = 2 ]"
  # Чужой пользователь сервера ссылкой войти не может, и она после него ещё годна.
  code=$(runuser -u nobody -- curl -s -o /dev/null -w '%{http_code}' "$link")
  [ "$code" = 403 ] || fail "чужой пользователь сервера вошёл по ссылке: $code"
  $client curl -s -D $WORK/headers -o /dev/null -c $WORK/jar "$link"
  csrf=$(sed -n 's/^[Ll]ocation: .*#k=\([^ \r]*\).*/\1/p' $WORK/headers)
  [ -n "$csrf" ] || { cat $WORK/headers; fail "вход через туннель"; }
  api() { $client curl -s -o $WORK/answer -w '%{http_code}' -b $WORK/jar "$@"; }
  [ "$(api -H "X-CSRF-Token: $csrf" http://127.0.0.1:$PORT/api/state)" = 200 ] || fail "панель через туннель не отвечает"
  [ "$(api -H "X-CSRF-Token: $csrf" http://127.0.0.1:$PORT/api/window)" = 200 ] && grep -q '"headless"' $WORK/answer || fail "окно не названо недоступным: $(cat $WORK/answer)"
  [ "$(api http://127.0.0.1:$PORT/api/state)" = 403 ] || fail "без токена страницы панель ответила"
  [ "$(api -X PUT -H "X-CSRF-Token: $csrf" -H 'Origin: http://example.com' -d '{"language":"en"}' http://127.0.0.1:$PORT/api/language)" = 403 ] || fail "чужой Origin принят"
  [ "$(api -X PUT -H "X-CSRF-Token: $csrf" -H "Origin: http://127.0.0.1:$PORT" -d '{"language":"en"}' http://127.0.0.1:$PORT/api/language)" = 200 ] || fail "свой Origin не принят: $(cat $WORK/answer)"
  [ "$($client curl -s -o /dev/null -w '%{http_code}' "$link")" = 403 ] || fail "ссылка сработала второй раз"
  ok "туннель SSH: вход одноразовой ссылкой, чужой пользователь и чужой Origin — отказ"

  ! $client curl -s --max-time 5 http://10.77.0.1:$PORT/ >/dev/null || fail "порт панели открыт наружу"
  exec 7>&-
  wait
  # Ключ туннеля — только туннель к этому порту: ни команд, ни других портов. Чужой ключ — ничего.
  # shellcheck disable=SC2086
  out=$($client $ssh -i $WORK/key liver@10.77.0.1 'id; cat /etc/passwd' </dev/null 2>&1 || true)
  ! grep -q 'uid=\|root:' <<<"$out" || fail "ключ туннеля выполнил команду"
  # shellcheck disable=SC2086
  out=$($client $ssh -i $WORK/key -W 127.0.0.1:22 liver@10.77.0.1 </dev/null 2>&1 || true)
  ! grep -q 'SSH-2.0' <<<"$out" || fail "ключ туннеля открыл другой порт"
  # shellcheck disable=SC2086
  ! $client $ssh -i $WORK/stranger liver@10.77.0.1 </dev/null >/dev/null 2>&1 || fail "вошёл чужой ключ"
  # Сокеты liver (через D-Bus systemd выполнит любую команду) и порты на самом сервере — тоже нет.
  # shellcheck disable=SC2086
  $client $ssh -i $WORK/key -N -L $WORK/bus:/run/user/$(id -u liver)/bus liver@10.77.0.1 </dev/null >$WORK/bus.log 2>&1 &
  until_ok 20 "туннель к сокету открыт у клиента" test -S $WORK/bus
  curl -s --max-time 5 --unix-socket $WORK/bus http://bus/ >/dev/null 2>&1 || true
  kill $! && wait $! || true
  grep -q 'open failed' $WORK/bus.log || { cat $WORK/bus.log; fail "ключ туннеля открыл сокет пользователя liver"; }
  # shellcheck disable=SC2086
  out=$(timeout 15 $client $ssh -i $WORK/key -N -o ExitOnForwardFailure=yes -R 45999:127.0.0.1:22 liver@10.77.0.1 </dev/null 2>&1 || true)
  grep -qi 'forwarding failed' <<<"$out" || fail "ключ туннеля открыл порт на сервере: $out"
  printf '%s' "$(cat $WORK/stranger.pub)" | liver key >/dev/null || fail "ключ без перевода строки не принят"
  ! echo 'не ключ' | liver key 2>/dev/null || fail "принято то, что не ключ"
  ok "ключ туннеля ничего, кроме туннеля, не даёт"

  liver stop || fail "liver stop"
  unit_is inactive || fail "служба не остановлена"
  sleep 15
  ! pgrep -u liver -f '/opt/Liver/app/(web-panel|console-core)' || fail "после остановки остались процессы панели"
  liver start || fail "liver start"
  # «Остановить» на странице: systemd не поднимает панель обратно.
  runuser -u liver -- env -i HOME=/home/liver USER=liver PATH=/usr/bin:/bin XDG_RUNTIME_DIR="/run/user/$(id -u liver)" $NODE $APP/web-panel/cli.mjs stop
  until_ok 30 "служба остановлена вместе с панелью" unit_is inactive
  sleep 15
  unit_is inactive || fail "systemd поднял панель, которую остановил человек"
  liver start || fail "liver start после остановки на странице"
  # Службы агентов нет: остановить агентов без неё некому, и команда поднимает её только для этого.
  kill -9 "$(pid_of console-core/service/service.mjs)"
  liver stop || fail "liver stop без службы агентов"
  sleep 5
  ! pgrep -u liver -f '/opt/Liver/app/(web-panel|console-core)' || fail "после остановки без службы остались процессы панели"
  liver start || fail "liver start после остановки без службы"
  ok "остановка и запуск"
  out=$(liver log -n 1000 --no-pager | wc -l)
  [ "$out" -lt 200 ] || fail "в журнале $out строк: что-то повторяется по кругу"
  ok "журнал: строк $out"
}

do_boot() {
  until_ok 120 "панель после перезагрузки" works
  ! who | grep '^liver' || fail "пользователь liver вошёл сам"
  unit_is active || fail "панель подняла не служба systemd"
  ok "после перезагрузки панель поднялась без входа человека"
}

# commit <файл> <sed-правка> <сообщение> — новая версия в main «на GitHub». → sha
commit() {
  rm -rf $WORK/next
  git clone -q $ORIGIN $WORK/next
  sed -i "$2" "$WORK/next/$1"
  git -C $WORK/next -c user.name=t -c user.email=t@example.com commit -q -a -m "$3"
  git -C $WORK/next push -q origin HEAD:main
  git -C $WORK/next rev-parse HEAD
}

do_versions() {
  serve_origin
  local old bad good file broken   # broken — правка, после которой версия проходит самопроверку, но не работает
  old=$(version)
  case $1 in
    server) file=web-panel/server.mjs broken='s/^if (isMain(import.meta.url)) {$/&\n  process.exit(7); \/\/ сломанная версия/' ;;
    service) file=console-core/service/service.mjs broken='s/^await runLauncher(import.meta.url.*$/if (process.argv[1]?.endsWith("service.mjs")) process.exit(7); \/\/ сломанная версия/' ;;
  esac
  bad=$(commit $file "$broken" "broken $1")
  git -C $ORIGIN show "$bad:$file" | grep 'сломанная версия' >/dev/null || fail "версия не сломана"
  liver update && fail "liver update сказал, что сломанная версия работает"
  [ "$(version)" = "$bad" ] || fail "сломанная версия не была включена"
  ok "версия с нерабочим $1 поставлена"
  until_ok 600 "возврат прежней версии" bash -c "[ \"\$(runuser -u liver -- git -C $APP rev-parse HEAD)\" = $old ]"
  until_ok 180 "прежняя версия работает" works
  until_ok 60 "папка обновления убрана" test ! -e $APP/.liver-update
  [ -z "$(runuser -u liver -- git -C $APP status --porcelain)" ] || fail "возврат оставил изменённые файлы"
  grep -q "$bad" /opt/Liver/data/panel/update-rejected.json || fail "неудачная версия не запомнена"
  [ "$(grep -o 'update.reverted' /opt/Liver/data/panel/update-problem.json | wc -l)" = 1 ] || fail "человеку не сказано о возврате"
  ok "версия с нерабочим $1 вернулась на прежнюю сама"

  # Исправление — поверх сломанной правки.
  git -C $WORK/next checkout -q "$old" -- $file
  git -C $WORK/next -c user.name=t -c user.email=t@example.com commit -q -a -m "fixed"
  git -C $WORK/next push -q origin HEAD:main
  good=$(git -C $WORK/next rev-parse HEAD)
  liver update || fail "исправленная версия не поставилась"
  until_ok 180 "новая версия подтвердила, что работает" test ! -e $APP/.liver-update
  [ "$(version)" = "$good" ] || fail "исправленная версия не осталась"
  works || fail "исправленная версия не работает"
  ok "исправленная версия поставлена и подтвердила, что работает"

  # Удаление — командами из docs/СЕРВЕР.md.
  sed -n '/^## Удаление/,/^## /p' $WORK/next/docs/СЕРВЕР.md | sed -n '/^```sh/,/^```/p' | sed '/^```/d' >$WORK/remove.sh
  [ -s $WORK/remove.sh ] || fail "в docs/СЕРВЕР.md нет команд удаления"
  bash -ex $WORK/remove.sh || fail "удаление"
  ! id liver 2>/dev/null && [ ! -e /opt/Liver ] && [ -z "$(ss -Hltn "sport = :$PORT")" ] || fail "после удаления что-то осталось"
  ok "удаление"
}

case ${1-} in
  install) do_install "$2" ;;
  boot) do_boot ;;
  versions) do_versions "$2" ;;
  *) echo "использование: check-server.sh install <репозиторий> | boot | versions server|service" >&2; exit 2 ;;
esac
