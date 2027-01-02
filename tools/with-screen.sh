#!/bin/sh
# Запустить команду на экране одноразовой машины CI: на Linux — виртуальный экран с оконным
# менеджером (без него окно не свернуть), на Windows и macOS экран уже есть. Своя шина D-Bus:
# на общей шине такой машины портал рабочего стола не поднимается, и любая программа GTK ждёт его 25 с.
# --wayland первым — вместо X11 экран Wayland без монитора (weston), и X11 программе не виден.
set -eu
wayland=
if [ "${1:-}" = --wayland ]; then wayland=1; shift; fi
if [ "$(uname -s)" != Linux ]; then exec "$@"; fi
if [ -z "$wayland" ]; then
  exec dbus-run-session -- xvfb-run -a -s "-screen 0 1600x1000x24" sh -c 'openbox & "$@"' with-screen "$@"
fi
XDG_RUNTIME_DIR="$(mktemp -d)"
export XDG_RUNTIME_DIR
exec env -u DISPLAY dbus-run-session -- sh -c '
  log="$XDG_RUNTIME_DIR/weston.log"
  weston --backend=headless --renderer=pixman --width=1600 --height=1000 --idle-time=0 --socket=liver >"$log" 2>&1 &
  weston=$!
  for _ in $(seq 100); do [ -S "$XDG_RUNTIME_DIR/liver" ] && break; sleep 0.1; done
  if [ ! -S "$XDG_RUNTIME_DIR/liver" ]; then cat "$log" >&2; exit 1; fi
  code=0
  WAYLAND_DISPLAY=liver GDK_BACKEND=wayland "$@" || code=$?
  kill "$weston"
  exit "$code"' with-screen "$@"
