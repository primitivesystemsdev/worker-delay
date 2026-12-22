#!/bin/sh
# Run two disposable containers sharing only loopback. No host Redis configuration.
set -eu
cd "$(dirname "$0")/.."
case "${1:-timers}" in
  timers) set -- real.mjs ;;
  sandbox) set -- sandbox.mjs ;;
  signals) set -- signals.mjs ;;
  observer) set -- observer.mjs ;;
  pickup) set -- pickup.mjs ;;
  capacity) set -- capacity.mjs ;;
  capacity-repeat) set -- capacity.mjs 6 ;;
  deploy) set -- drain.mjs ;;
  deploy-30s) set -- drain.mjs 30s ;;
  *) echo "Usage: sh reproduce/run.sh [timers|sandbox|signals|observer|pickup|capacity|capacity-repeat|deploy|deploy-30s]" >&2; exit 2 ;;
esac
node_image=node:24.20.0-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e
redis_image=redis:7.4-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe
test -d reproduce/node_modules/bullmq || { echo 'Run npm ci --ignore-scripts --prefix reproduce first' >&2; exit 1; }
cache=$(docker run --rm --network none --memory=128m -d "$redis_image" redis-server --save "" --appendonly no)
trap 'docker rm -f "$cache" >/dev/null' EXIT
trap 'exit 1' INT TERM
n=0
until docker exec "$cache" redis-cli ping | grep -q PONG; do
  n=$((n+1))
  test "$n" -lt 40 || exit 2
  sleep 0.25
done
docker run --rm --network "container:$cache" --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:rw,nosuid,nodev,noexec,size=16m --memory=384m --pids-limit 64 --cpus=2 -w /lab/reproduce \
  -v "$PWD/examples/occupancy.mjs:/lab/examples/occupancy.mjs:ro" \
  -v "$PWD/index.mjs:/lab/index.mjs:ro" -v "$PWD/reproduce:/lab/reproduce:ro" \
  -e DISPOSABLE_WORKER_LAB=1 "$node_image" timeout -k 4s 70s node "$@"
