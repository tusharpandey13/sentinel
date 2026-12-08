#!/usr/bin/env bash
# One throwaway Paseo 0.16.2 daemon on loopback for the Sentinel E2E (no relay, clean env, scratch PASEO_HOME,
# mock provider via PASEO_NODE_ENV=development). Never touches the live daemon (~/.paseo, port 6767).
# Usage: rig.sh up | down | restart | restart-pg | kill9 | cli <args...> | log [n]
set -euo pipefail
P=${PASEO_BIN:-paseo}
R=${SENTINEL_E2E_DIR:-/tmp/sn-e2e}
PORT=${SENTINEL_E2E_PORT:-7821}
REPO=$(cd "$(dirname "$0")/.." && pwd)
H=$R/home
cleanenv(){ env -i PATH="$PATH" HOME="$H" LANG=C.UTF-8 PASEO_HOME="$H/.paseo" PASEO_LISTEN="127.0.0.1:$PORT" PASEO_RELAY_ENABLED=false PASEO_DICTATION_ENABLED=false PASEO_NODE_ENV=development SENTINEL_TEST_HOOKS=1 "$@"; }
running(){ pgrep -f "daemon run --home $H/.paseo" >/dev/null; }
start(){
  cleanenv setsid nice -n 19 ionice -c 3 $P daemon run --home $H/.paseo </dev/null >>$R/daemon.log 2>&1 &
  for i in $(seq 90); do cleanenv $P --host 127.0.0.1:$PORT ls >/dev/null 2>&1 && break; sleep 1; done
  echo "up: $(cat $H/.paseo/server-id 2>/dev/null) port $PORT"
}
case "${1:-}" in
  up)
    [ "$PORT" = 6767 ] && { echo "refusing the live port" >&2; exit 2; }
    mkdir -p $H/.paseo/plugin-settings/sentinel $R/steps $R/work; chmod 700 $R $H
    [ -f $H/.paseo/config.json ] || printf '{"version":1,"pluginsEnabled":true,"daemon":{"relay":{"enabled":false}},"plugins":{"sentinel":{"source":"directory","path":"%s","enabled":true}}}' "$REPO" > $H/.paseo/config.json
    printf '{"version":2,"values":{"allowedRoots":["%s/steps"],"tickSeconds":15,"permissionNotifyMinutes":1,"permissionRepeatMinutes":5,"reopenHoldMinutes":1,"respawn":true}}' "$R" > $H/.paseo/plugin-settings/sentinel/sentinel.json
    running || start ;;
  restart) pkill -f "daemon run --home $H/.paseo" || true; for i in $(seq 30); do running || break; sleep 1; done; start ;;
  restart-pg) # like systemd KillMode=control-group: SIGTERM to the daemon and its plugin children at once
    pid=$(pgrep -f "daemon run --home $H/.paseo" | head -1); [ -n "$pid" ] && kill -TERM -- "-$(ps -o pgid= -p "$pid" | tr -d ' ')" || true
    for i in $(seq 30); do running || break; sleep 1; done; start ;;
  kill9) pkill -9 -f "daemon run --home $H/.paseo" || true; pkill -9 -f "$H/.paseo" || true ;;
  down) pkill -f "daemon run --home $H/.paseo" || true; sleep 2; pkill -9 -f "$H/.paseo" || true ;;
  cli) shift; cleanenv $P --host 127.0.0.1:$PORT "$@" ;;
  log) tail -n ${2:-40} $R/daemon.log ;;
  *) echo "usage: $0 up|down|restart|kill9|cli ...|log [n]" >&2; exit 2 ;;
esac
