#!/usr/bin/env bash
# Test-only Linux/WSL store supervisor. Never points at an installed cluster.
set -euo pipefail
PGPORT=$1
REDISPORT=$2
bin=$(pg_config --bindir)
base=$(mktemp -d /tmp/mirro-release.XXXXXXXX)
runner=()
if [ "$(id -u)" = 0 ]; then
  chown postgres "$base"
  runner=(runuser -u postgres --)
fi
as_user() { "${runner[@]}" "$@"; }
pg() { as_user "$bin/pg_ctl" -D "$base/pg" -s -w "$@"; }
stop_redis() {
  if [ -s "$base/redis.pid" ]; then
    local pid
    pid=$(cat "$base/redis.pid")
    if [[ "$pid" =~ ^[0-9]+$ ]] && [[ "$(as_user readlink "/proc/$pid/cwd")" = "$base" ]]; then
      kill -TERM "$pid"
      for _ in {1..100}; do
        test -e "$base/redis.pid" || return 0
        sleep 0.1
      done
      return 1
    fi
  fi
}
cleanup() {
  stop_redis || true
  if [ -s "$base/pg/postmaster.pid" ]; then pg stop -m fast || true; fi
  echo "Test data retained at $base" >&2
}
trap cleanup EXIT
start_pg() {
  pg start -l "$base/pg.log" -o "-p $PGPORT -k $base -h 127.0.0.1 -c shared_preload_libraries=pg_stat_statements -c shared_buffers=32MB"
}
start_redis() {
  as_user redis-server --bind 127.0.0.1 --port "$REDISPORT" --daemonize yes --dir "$base" --logfile "$base/redis.log" --pidfile "$base/redis.pid" --appendonly yes
  for _ in {1..50}; do
    if [ -s "$base/redis.pid" ] && redis-cli -p "$REDISPORT" ping | grep -q PONG; then return 0; fi
    sleep 0.1
  done
  return 1
}
read -r password
as_user sh -c 'umask 077; cat > "$1/password"' _ "$base" <<< "$password"
as_user "$bin/initdb" -D "$base/pg" -U mirro --auth-local=trust --auth-host=scram-sha-256 --pwfile="$base/password" > /dev/null
start_pg
as_user createdb -U mirro -p "$PGPORT" -h "$base" mirro_release_test
as_user psql -U mirro -p "$PGPORT" -h "$base" -d mirro_release_test -qc "CREATE EXTENSION pg_stat_statements"
start_redis
echo READY
while read -r message; do
  case "$message" in
    redis-down) stop_redis ;;
    redis-up) start_redis ;;
    postgres-restart) pg stop -m fast; start_pg ;;
    quit) break ;;
    *) exit 1 ;;
  esac
  echo READY
done
